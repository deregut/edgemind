import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { conversations, memories, runSteps } from "../src/db/schema";
import { documentTokens } from "../src/lib/textsearch";
import {
  compactionBudget, compactionCut, elideMessage, elidePart, elidedIndex, elisionCut, estimateTokens, isElidablePart, messageTokens, normalizeMemorySettings,
} from "../src/memory";
import { isCutBoundary, pinnedUserIndex } from "../src/memory";
import { DEFAULT_MEMORY_SETTINGS } from "../../shared/src/index";
import { Harness, textReply, convOf, runIdOf } from "./harness";
import { S3Mock } from "./s3-mock";

function fakeEmbed(text: string, dim = 64): number[] {
  const v = new Array(dim).fill(0);
  for (const t of documentTokens(text)) {
    let h = 2166136261;
    for (const ch of t) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619) >>> 0;
    v[h % dim] += 1;
  }
  const n = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1;
  return v.map((x) => x / n);
}

const s3 = new S3Mock();
const h = new Harness({ deps: { s3Fetch: s3.fetch }, autoExtract: true });
let embedCalls: string[][] = [];
const embedRoute = async (url: URL, init: RequestInit) => {
  if (url.href !== "https://mock.embed/v1/embeddings") return undefined;
  const body = JSON.parse(String(init.body));
  embedCalls.push(body.input);
  return Response.json({ data: (body.input as string[]).map((t, i) => ({ index: i, embedding: fakeEmbed(t) })) });
};
const sys = (i: number) => h.llmBodies[i].messages[0].content as string;
const waitFor = async (fn: () => Promise<boolean>, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timeout");
};
const allMemories = () => h.t.database.db.select().from(memories);

beforeAll(async () => {
  await h.setup();
  await h.client().req("PUT", "/settings/memory", { autoExtract: false });
});
afterAll(() => h.teardown());
beforeEach(async () => {
  h.script = [];
  h.llmBodies = [];
  h.routes = [embedRoute];
  embedCalls = [];
  await h.t.database.query("DELETE FROM memories");
});

describe("token estimate and compaction cut", () => {
  it("estimates CJK vs Latin and cuts before a user message, keeping recent turns", () => {
    expect(estimateTokens("你好世界")).toBe(4);
    expect(estimateTokens("abcdefgh")).toBe(2);
    const mk = (role: string, n: number) => ({ id: `${role}${Math.random()}`, role, parts: [{ type: "text", text: "字".repeat(n) }] }) as any;
    const branch = [mk("user", 100), mk("assistant", 300), mk("user", 100), mk("assistant", 300), mk("user", 50), mk("assistant", 50)];
    expect(compactionCut(branch, 0, 10_000, 100, 0)).toBeNull(); // fits
    const cut = compactionCut(branch, 0, 500, 150, 0)!;
    expect(branch[cut].role).toBe("user");
    expect(cut).toBe(4);
    expect(compactionCut(branch, 2, 300, 10_000, 0)).toBe(4); // keeps everything it can, but must cut something
    expect(compactionCut([mk("user", 5000), mk("assistant", 10)], 0, 100, 10, 0)).toBeNull(); // a single turn can't be compacted
  });
});

// ---- in-turn compaction (0.4.2): one user message followed by many tool steps ----
let seq = 0;
const row = (role: string, parts: any[]) => ({ id: `m${++seq}`, role, parts }) as any;
const userMsg = (text: string) => row("user", [{ type: "text", text }]);
const step = (n: number, resultChars: number, text = "") => [
  row("assistant", [...(text ? [{ type: "text", text }] : []), { type: "tool_call", id: `c${n}`, name: "probe", args: { n } }]),
  row("tool", [{ type: "tool_result", callId: `c${n}`, name: "probe", result: "r".repeat(resultChars) }]),
];
/** Every tool_call in the kept part has its result right after it, and every result belongs to the call before it. */
function paired(kept: any[]): boolean {
  for (let i = 0; i < kept.length; i++) {
    const m = kept[i];
    if (m.role === "tool") {
      const prev = kept[i - 1];
      if (!prev || prev.role !== "assistant") return false;
      const ids = new Set(prev.parts.filter((p: any) => p.type === "tool_call").map((p: any) => p.id));
      if (!m.parts.every((p: any) => p.type !== "tool_result" || ids.has(p.callId))) return false;
    }
    if (m.role === "assistant" && m.parts.some((p: any) => p.type === "tool_call") && kept[i + 1]?.role !== "tool" && i + 1 < kept.length) return false;
  }
  return kept[0]?.role !== "tool";
}

describe("in-turn compaction: cut logic, elision, ceiling", () => {
  it("step-boundary cuts inside one long turn keep tool calls paired and pin the user request", () => {
    const branch = [userMsg("build the thing"), ...Array.from({ length: 20 }, (_, i) => step(i, 400, "x".repeat(200))).flat()];
    // the old rule (user boundaries only) could not cut this turn at all; now it cuts at a step boundary
    const cut = compactionCut(branch, 0, 1000, 600, 0)!;
    expect(cut).toBeGreaterThan(1);
    expect(branch[cut].role).toBe("assistant");
    expect(branch[cut - 1].role).toBe("tool");
    expect(isCutBoundary(branch, cut)).toBe(true);
    expect(pinnedUserIndex(branch, cut)).toBe(0);
    const kept = [branch[0], ...branch.slice(cut)];
    expect(paired(kept)).toBe(true);
    // the kept part (with the pinned request) fits in keepTokens
    expect(kept.reduce((n, m) => n + messageTokens(m), 0)).toBeLessThanOrEqual(600);
    // never right after the user message, never before a tool row
    expect(isCutBoundary(branch, 1)).toBe(false);
    expect(isCutBoundary(branch, 2)).toBe(false);
    // a later cut continues from the covered index
    const cut2 = compactionCut(branch, cut, 300, 200, 0)!;
    expect(cut2).toBeGreaterThan(cut);
    expect(isCutBoundary(branch, cut2)).toBe(true);
  });

  it("prefers the longest kept suffix; a user boundary is still a boundary; the latest step alone over keep still cuts", () => {
    const branch = [userMsg("q1"), ...step(1, 100), userMsg("q2"), ...step(2, 100), ...step(3, 100)];
    expect(compactionCut(branch, 0, 10, 10_000, 0)).toBe(3); // everything since q2 fits: cut before q2 (keeps it all)
    // huge last step: keep just that step instead of leaving the turn unbounded
    const big = [userMsg("go"), ...step(1, 50), ...step(2, 50), ...step(3, 40_000)];
    const cut = compactionCut(big, 0, 100, 100, 0)!;
    expect(cut).toBe(5);
    expect(big[cut].role).toBe("assistant");
    // nothing to cut: a single user message with its first answer
    expect(compactionCut([userMsg("x".repeat(5000)), row("assistant", [{ type: "text", text: "a" }])], 0, 10, 10, 0)).toBeNull();
  });

  it("run notices (system rows) between steps are fine: the cut lands before the next assistant message", () => {
    const notice = row("system", [{ type: "text", text: "[System notice]", notice: "run_check" }]);
    const branch = [userMsg("go"), ...step(1, 2000), notice, ...step(2, 10)];
    const cut = compactionCut(branch, 0, 10, 100, 0)!;
    expect(branch[cut].role).toBe("assistant");
    expect(cut).toBe(4);
  });

  it("elision stub: long tool results and long tool-call arguments become short English stubs; short ones stay", () => {
    const long = { type: "tool_result", callId: "a", name: "file_read", result: "z".repeat(5000) } as any;
    const short = { type: "tool_result", callId: "b", name: "probe", result: "ok" } as any;
    expect(isElidablePart(long)).toBe(true);
    expect(isElidablePart(short)).toBe(false);
    const e = elidePart(long) as any;
    expect(e.callId).toBe("a");
    expect(e.result).toBe("[Earlier output of file_read elided to save context (5000 chars). Re-run the tool or re-read the file if you need it again.]");
    expect(elidePart(short)).toBe(short);
    const call = { type: "tool_call", id: "w", name: "file_write", args: { path: "a.txt", content: "y".repeat(3000) } } as any;
    const ec = elidePart(call) as any;
    expect(ec).toMatchObject({ id: "w", name: "file_write", args: { path: "a.txt", content: "[3000 chars elided to save context]" } });
    const m = { id: "x", role: "tool", parts: [long] } as any;
    expect(messageTokens(elideMessage(m))).toBeLessThan(60);
    expect(m.parts[0].result.length).toBe(5000); // the stored message is untouched
    expect(elidedIndex([{ id: "a" }, { id: "b" }], "a")).toBe(1);
    expect(elidedIndex([{ id: "a" }], "gone")).toBe(0);
  });

  it("elision cut: older tool outputs only, never the latest step; moves forward only", () => {
    const branch = [userMsg("go"), ...Array.from({ length: 10 }, (_, i) => step(i, 4000)).flat()];
    const e = elisionCut(branch, 0, 0, 2500)!;
    expect(e).toBeGreaterThan(0);
    expect(e).toBeLessThanOrEqual(branch.length - 2); // the last assistant + its tool result stay verbatim
    expect(elisionCut(branch, 0, e, 2500)).toBeNull(); // already elided that far
    // even with keep = 0, the latest step is never elided
    expect(elisionCut(branch, 0, 0, 0)).toBe(branch.length - 2);
    // nothing elidable (short results) → no move
    const small = [userMsg("go"), ...step(1, 10), ...step(2, 10), ...step(3, 10)];
    expect(elisionCut(small, 0, 0, 0)).toBeNull();
    // cut sizes count the elided prefix as stubs: with everything but the last step elided, it fits
    const sizesFit = compactionCut(branch, 0, 3000, 2500, 0, { elidedUntil: branch.length - 2 });
    expect(sizesFit).toBeNull();
  });

  it("absolute ceiling: maxContextTokens caps the working window; blank = ratio only; validated", () => {
    const s = structuredClone(DEFAULT_MEMORY_SETTINGS);
    expect(s.compaction.maxContextTokens).toBe(200_000);
    // budget = min(threshold × window, window − max(15%, 16,000)) — 0.9 × 200,000 = 180,000 but 200,000 − 30,000 = 170,000
    expect(compactionBudget({ contextLength: 1_000_000 }, s)).toEqual({ window: 200_000, budget: 170_000, keep: 50_000, userKeep: 20_000, contextLengthKnown: true });
    expect(compactionBudget({ contextLength: 32_000 }, s).window).toBe(32_000);
    expect(compactionBudget({ contextLength: null }, s)).toMatchObject({ window: 128_000, contextLengthKnown: false });
    // a window learned from a provider rejection replaces the default for a model without a context length
    expect(compactionBudget({ contextLength: null }, s, 64_000)).toMatchObject({ window: 64_000, budget: 48_000, contextLengthKnown: true });
    // small windows keep 15% for output (OpenCode); a lower threshold wins
    expect(compactionBudget({ contextLength: 20_000 }, s).budget).toBe(17_000);
    expect(compactionBudget({ contextLength: 20_000 }, { ...s, compaction: { ...s.compaction, threshold: 0.5 } }).budget).toBe(10_000);
    s.compaction.maxContextTokens = null;
    expect(compactionBudget({ contextLength: 1_000_000 }, s)).toEqual({ window: 1_000_000, budget: 850_000, keep: 250_000, userKeep: 20_000, contextLengthKnown: true });
    const n = (v: unknown) => normalizeMemorySettings({ compaction: { maxContextTokens: v } }).compaction!.maxContextTokens;
    expect(n(undefined)).toBe(200_000);
    expect(n(null)).toBeNull();
    expect(n("")).toBeNull();
    expect(n(0)).toBeNull();
    expect(n(100)).toBe(8_000);
    expect(n("150000")).toBe(150_000);
    expect(n(99_000_000)).toBe(10_000_000);
    expect(() => n("lots")).toThrow();
    expect(() => n({})).toThrow();
    expect(() => n(-5)).toThrow();
  });
});

describe("maxContextTokens setting API", () => {
  it("defaults to 200,000, round-trips blank (no cap) and a number, rejects garbage with 400", async () => {
    const c = h.client();
    const s0 = (await c.get("/settings/memory")).body;
    expect(s0.compaction.maxContextTokens).toBe(200_000);
    let r = await c.req("PUT", "/settings/memory", { ...s0, compaction: { ...s0.compaction, maxContextTokens: null } });
    expect(r.status).toBe(200);
    expect((await c.get("/settings/memory")).body.compaction.maxContextTokens).toBeNull();
    r = await c.req("PUT", "/settings/memory", { ...s0, compaction: { ...s0.compaction, maxContextTokens: 64_000 } });
    expect(r.body.compaction.maxContextTokens).toBe(64_000);
    r = await c.req("PUT", "/settings/memory", { ...s0, compaction: { ...s0.compaction, maxContextTokens: "many" } });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("maxContextTokens");
    expect((await c.get("/settings/memory")).body.compaction.maxContextTokens).toBe(64_000);
    await c.req("PUT", "/settings/memory", s0);
  });
});

describe("memory management API + settings", () => {
  it("CRUD, filters, bulk delete, settings round-trip, re-embed", async () => {
    const c = h.client();
    const pid = (await c.post("/projects", { name: "記憶專案" })).body.id;
    expect((await c.post("/memories", { content: "" })).status).toBe(400);
    expect((await c.post("/memories", { content: "x", scope: "project" })).status).toBe(400);
    const g = await c.post("/memories", { content: "使用者偏好深色主題", scope: "global" });
    expect(g.body).toMatchObject({ scope: "global", source: "user", embeddingModel: null });
    const p = await c.post("/memories", { content: "這個專案用 Postgres 17", scope: "project", projectId: pid });
    expect(p.body).toMatchObject({ scope: "project", projectId: pid });
    expect((await c.get("/memories")).body.total).toBe(2);
    expect((await c.get(`/memories?scope=project&projectId=${pid}`)).body.items.map((m: any) => m.id)).toEqual([p.body.id]);
    expect((await c.get(`/memories?q=${encodeURIComponent("深色")}`)).body.items.map((m: any) => m.id)).toEqual([g.body.id]);
    const u = await c.req("PATCH", `/memories/${g.body.id}`, { content: "使用者偏好淺色主題", scope: "project", projectId: pid });
    expect(u.body).toMatchObject({ content: "使用者偏好淺色主題", scope: "project", projectId: pid });

    // settings
    const s0 = (await c.get("/settings/memory")).body;
    expect(s0).toMatchObject({ autoRecall: true, recallK: 5, compaction: { enabled: true, threshold: 0.9 } });
    const s1 = await c.req("PUT", "/settings/memory", { ...s0, recallK: 99, minScore: 0.5, compaction: { ...s0.compaction, threshold: 2 } });
    expect(s1.body).toMatchObject({ recallK: 20, minScore: 0.5, compaction: { threshold: 0.95 } });
    await c.req("PUT", "/settings/memory", { ...s0 });

    // embeddings configured later → re-embed existing rows
    const ep = (await c.post("/providers", { type: "embedding", kind: "openai_compatible", name: "MockEmb", baseUrl: "https://mock.embed/v1", apiKey: "emb-key-123456" })).body.id;
    await c.req("PUT", `/providers/${ep}/models`, { models: [{ modelId: "emb-large" }] });
    const re = await c.post("/memories/reembed");
    expect(re.body).toMatchObject({ done: 2, remaining: 0, model: "emb-large" });
    expect((await allMemories()).every((m) => m.embeddingDim === 64)).toBe(true);

    expect((await c.post("/memories/bulk-delete", { ids: [p.body.id] })).body.deleted).toBe(1);
    expect((await c.post("/memories/bulk-delete", { all: true })).body.deleted).toBe(1);
  });
});

describe("auto recall", () => {
  it("injects relevant memories (vector with similarity floor), embeds the query once per segment, can be turned off", async () => {
    const c = h.client();
    await c.post("/memories", { content: "使用者養了一隻叫做麻糬的柴犬", scope: "global" });
    await c.post("/memories", { content: "使用者的公司在新竹科學園區", scope: "global" });
    embedCalls = [];
    h.script = [
      { sse: `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "e1", type: "function", function: { name: "echo", arguments: '{"text":"x"}' } }] }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n` },
      textReply("麻糬很可愛"),
    ];
    await h.chat({ content: "我的柴犬麻糬最近不太吃飯" });
    expect(sys(0)).toContain("# 相關記憶");
    expect(sys(0)).toContain("麻糬的柴犬");
    expect(sys(0)).not.toContain("新竹"); // below the similarity floor
    expect(sys(1)).toContain("麻糬的柴犬");
    expect(embedCalls.filter((x) => x[0].includes("不太吃飯"))).toHaveLength(1); // two model steps, one query embedding

    const s = (await c.get("/settings/memory")).body;
    await c.req("PUT", "/settings/memory", { ...s, autoRecall: false });
    h.llmBodies = [];
    h.script = [textReply("ok")];
    await h.chat({ content: "我的柴犬麻糬最近不太吃飯" });
    expect(sys(0)).not.toContain("# 相關記憶");
    await c.req("PUT", "/settings/memory", { ...s, autoRecall: true });
  });
});

describe("auto extraction", () => {
  it("adds / updates memories from the finished exchange in the background, filters secrets, skips trivial turns", async () => {
    const c = h.client();
    const s = (await c.get("/settings/memory")).body;
    await c.req("PUT", "/settings/memory", { ...s, autoExtract: true });
    h.script = [
      textReply("了解，之後都用正體中文回覆你。"),
      textReply('```json\n[{"op":"add","content":"使用者希望回覆一律使用正體中文","scope":"global"},{"op":"add","content":"使用者的 API key 是 sk-abcdefghijklmnop"},{"op":"update","id":"00000000-0000-0000-0000-000000000000","content":"偽造的更新"}]\n```'),
    ];
    await h.chat({ content: "以後請你都用正體中文回答我，謝謝" });
    await waitFor(async () => (await allMemories()).length > 0);
    await new Promise((r) => setTimeout(r, 100));
    const rows = await allMemories();
    expect(rows.map((m) => [m.content, m.source, m.scope])).toEqual([["使用者希望回覆一律使用正體中文", "auto", "global"]]);
    expect(rows[0].embeddingDim).toBe(64);
    const extractReq = h.llmBodies[1];
    expect(extractReq.messages[0].content).toContain("萃取");
    expect(extractReq.messages[1].content).toContain("以後請你都用正體中文回答我");

    // second exchange: the extractor sees the existing memory and updates it
    const id = rows[0].id;
    h.llmBodies = [];
    h.script = [textReply("好的"), (body: any) => {
      expect(body.messages[1].content).toContain(id);
      return textReply(JSON.stringify([{ op: "update", id, content: "使用者希望回覆一律使用正體中文，並附上英文術語" }]));
    }];
    await h.chat({ content: "用正體中文回答時，專有名詞請附上英文術語" });
    await waitFor(async () => (await allMemories())[0].content.includes("英文術語"));
    expect(await allMemories()).toHaveLength(1);

    // trivial turn → no extraction call
    h.llmBodies = [];
    h.script = [textReply("嗨")];
    await h.chat({ content: "嗨" });
    await new Promise((r) => setTimeout(r, 100));
    expect(h.llmBodies).toHaveLength(1);
    await c.req("PUT", "/settings/memory", { ...s, autoExtract: false });
  });
});

describe("conversation compaction", () => {
  it("summarizes older turns when the prompt nears the context window; summary only applies on its branch; manual compact", async () => {
    const c = h.client();
    const prov = (await c.get("/providers")).body.find((p: any) => p.type === "llm");
    const long = (tag: string) => `${tag}：${"這是一段很長的內容。".repeat(50)}`; // ~500 tokens
    const s0 = (await c.get("/settings/memory")).body;
    await c.req("PUT", "/settings/memory", { ...s0, compaction: { ...s0.compaction, keepRecentRatio: 0.05, threshold: 0.7 } });

    h.script = [textReply(long("回答一"))];
    const r1 = await h.chat({ content: long("問題一") });
    const conv = convOf(r1.events);
    // size the mock model's window so that turn 2 fits and turn 3 does not (fixed = system + tool schemas)
    const fixed = estimateTokens(h.llmBodies[0].messages[0].content) + estimateTokens(JSON.stringify(h.llmBodies[0].tools));
    await c.req("PUT", `/providers/${prov.id}/models`, { models: [{ modelId: "mock-1", capabilities: { tools: true, vision: true }, contextLength: Math.ceil((fixed + 1800) / 0.7) }] });
    h.script = [textReply(long("回答二"))];
    await h.chat({ conversationId: conv, content: long("問題二") });
    let [row] = await h.t.database.db.select().from(conversations).where(eq(conversations.id, conv));
    expect(row.summaryUpTo).toBeNull();

    // third turn pushes the prompt over 70% of 3000 → summary first, then the answer
    h.llmBodies = [];
    h.script = [textReply("- 使用者問了問題一與問題二\n- 助理分別回答"), textReply("第三個回答")];
    const r3 = await h.chat({ conversationId: conv, content: "問題三：總結一下" });
    expect(h.llmBodies).toHaveLength(2);
    expect(h.llmBodies[0].messages[0].content).toContain("You compress");
    const finalReq = h.llmBodies[1];
    expect(finalReq.messages[0].content).toContain("# 先前對話摘要");
    expect(finalReq.messages[0].content).toContain("使用者問了問題一與問題二");
    expect(JSON.stringify(finalReq.messages.slice(1))).not.toContain("問題一：");
    expect(finalReq.messages.at(-1).content).toBe("問題三：總結一下");
    [row] = await h.t.database.db.select().from(conversations).where(eq(conversations.id, conv));
    expect(row.summaryUpTo).toBeTruthy();
    const steps = await h.t.database.db.select().from(runSteps).where(eq(runSteps.runId, runIdOf(r3.events)));
    expect(steps.some((s) => s.kind === "compacted")).toBe(true);

    // an edit that branches off before the summarized part does not use the summary
    const msgs = (await c.get(`/conversations/${conv}/messages`)).body.messages;
    const firstUser = msgs.find((m: any) => m.role === "user");
    h.llmBodies = [];
    h.script = [textReply("分支回答")];
    await h.chat({ conversationId: conv, content: "改問別的", parentId: firstUser.parentId ?? null });
    expect(h.llmBodies[0].messages[0].content).not.toContain("# 先前對話摘要");

    // manual compaction endpoint
    await c.req("PUT", `/providers/${prov.id}/models`, { models: [{ modelId: "mock-1", capabilities: { tools: true, vision: true } }] });
    const c2 = convOf((await (async () => { h.script = [textReply("A1")]; return h.chat({ content: "短問題一" }); })()).events);
    h.script = [textReply("A2")];
    await h.chat({ conversationId: c2, content: "短問題二" });
    h.script = [textReply("- 摘要內容")];
    const mc = await c.post(`/conversations/${c2}/compact`);
    expect(mc.body).toMatchObject({ compacted: true, summarizedMessages: 2, summary: "- 摘要內容" });
    await c.req("PUT", "/settings/memory", s0);
  });
});
