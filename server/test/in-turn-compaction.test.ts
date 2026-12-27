/**
 * 0.4.2: compaction inside ONE long agent task (one user message, many tool steps). Before, compaction could only cut at
 * a user message, so the current turn grew until the model's window and every step resent it. Now old tool outputs are
 * elided and, when that is not enough, earlier steps are summarized at a step boundary, with the user's request pinned.
 * Also: 繼續執行 after a full-permissions token cap really grants a fresh allowance (more than one step).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { builtinRegistry, type Tool } from "../src/agent/tools";
import { conversations, runSteps } from "../src/db/schema";
import { estimateTokens } from "../src/memory";
import { Harness, convOf, lastEvent, runIdOf, textReply, type Reply } from "./harness";

const OUTPUT_CHARS = 4200; // ≈ 1,050 tokens per tool result
const bigProbe: Tool = {
  name: "probe", description: "returns a long report", risk: "read",
  parameters: { type: "object", properties: { n: { type: "integer" } } },
  async execute(args: any) { return `report ${args?.n}: ${"lorem ".repeat(OUTPUT_CHARS / 6)}`; },
};
const h = new Harness({ tools: builtinRegistry().register(bigProbe), guardsOff: true });

const chunk = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const usage = (i: number, o: number) => `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: i, completion_tokens: o } })}\n\n`;
/** An assistant step with some text (not elidable) and one probe call; usage reports the prompt it was sent. */
const stepReply = (n: number, promptTokens: number): Reply => ({
  sse: chunk({ role: "assistant", content: `Step ${n}: ${"thinking about the next probe ".repeat(40)}` })
    + chunk({ tool_calls: [{ index: 0, id: `p${n}`, type: "function", function: { name: "probe", arguments: JSON.stringify({ n }) } }] })
    + chunk({}, "tool_calls") + usage(promptTokens, 50) + "data: [DONE]\n\n",
});

/** Estimated tokens of the conversation part of an OpenAI-style request (system prompt excluded). */
const msgTokens = (body: any): number =>
  body.messages.slice(1).reduce((n: number, m: any) =>
    n + 4 + estimateTokens(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")) + (m.tool_calls ? estimateTokens(JSON.stringify(m.tool_calls)) : 0), 0);

/** Provider validity: every tool_call is answered right after its assistant message, every tool message by its call. */
function checkPairing(body: any) {
  const msgs = body.messages;
  for (let i = 1; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "tool") {
      let j = i - 1;
      while (msgs[j].role === "tool") j--;
      expect(msgs[j].role).toBe("assistant");
      expect((msgs[j].tool_calls ?? []).map((c: any) => c.id)).toContain(m.tool_call_id);
    }
    if (m.role === "assistant" && m.tool_calls?.length) {
      const answered = new Set<string>();
      for (let k = i + 1; k < msgs.length && msgs[k].role === "tool"; k++) answered.add(msgs[k].tool_call_id);
      for (const c of m.tool_calls) expect(answered.has(c.id)).toBe(true);
    }
  }
  expect(msgs[1].role).toBe("user");
}

/** Scripted long task: `steps` probe calls, then a final answer; summarizer requests (no tools) get a summary. */
function longTask(steps: number) {
  const st = { agent: [] as any[], summaries: 0 };
  const fn = (body: any): Reply => {
    if (!body.tools?.length) return textReply(`- summary ${++st.summaries}: the user asked for ${steps} probes; earlier probes are done`);
    const n = st.agent.length;
    st.agent.push(body);
    // like a real provider, usage counts the whole prompt (system + tool schemas + messages)
    return n >= steps ? textReply(`all ${steps} probes done`, [fixed + msgTokens(body), 20]) : stepReply(n, fixed + msgTokens(body));
  };
  return { st, script: Array.from({ length: steps * 3 + 20 }, () => fn) };
}

const REQUEST = "TASK-REQUEST: call the probe tool 40 times, one per step, then report.";
let fixed = 0;
let window = 0;
const MESSAGE_BUDGET = 6000; // window × 0.7 − fixed prompt

beforeAll(async () => {
  await h.setup();
  const c = h.client();
  // measure the fixed prompt (system + tool schemas) and size the mock model's window around it
  h.script = [textReply("hi")];
  await h.chat({ content: "hello" });
  fixed = estimateTokens(h.llmBodies[0].messages[0].content) + estimateTokens(JSON.stringify(h.llmBodies[0].tools));
  window = Math.ceil((fixed + MESSAGE_BUDGET) / 0.7);
  const prov = (await c.get("/providers")).body.find((p: any) => p.type === "llm");
  await c.req("PUT", `/providers/${prov.id}/models`, { models: [{ modelId: "mock-1", capabilities: { tools: true, vision: true }, contextLength: window }] });
  // this suite sizes the window around a 0.7 threshold (the default is 0.9 since 0.4.3)
  const s0 = (await c.get("/settings/memory")).body;
  await c.req("PUT", "/settings/memory", { ...s0, compaction: { ...s0.compaction, threshold: 0.7 } });
});
afterAll(() => h.teardown());
beforeEach(async () => {
  h.script = [];
  h.llmBodies = [];
  await h.t.database.query(`DELETE FROM settings WHERE key IN ('permission_mode','full_mode_caps')`);
});

async function drive(first: Awaited<ReturnType<typeof h.chat>>) {
  let r = first;
  for (let i = 0; i < 10 && lastEvent(r.events).type === "continue"; i++) r = await h.chat({ runId: runIdOf(first.events), action: "continue" });
  return r;
}

describe("compaction inside one long task", () => {
  it("one user message + 40 steps of large tool outputs: the prompt per step stays bounded and the run completes", async () => {
    const { st, script } = longTask(40);
    h.script = script;
    const r = await drive(await h.chat({ content: REQUEST, maxSteps: 200 }));
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed", reason: "stop" });
    expect(st.agent).toHaveLength(41);

    const sizes = st.agent.map(msgTokens);
    const uncompacted = 40 * (OUTPUT_CHARS / 4 + 300);
    // bounded: never more than the message budget plus one step's growth — far below the ~50k an uncompacted turn reaches
    expect(Math.max(...sizes)).toBeLessThan(MESSAGE_BUDGET + 2000);
    expect(Math.max(...sizes)).toBeLessThan(uncompacted / 4);
    for (const body of st.agent) {
      checkPairing(body);
      // the user's request stays verbatim as the first message on every step
      expect(body.messages[1]).toMatchObject({ role: "user", content: REQUEST });
    }
    // the model always sees the output it just asked for
    for (let i = 1; i < st.agent.length; i++) expect(String(st.agent[i].messages.at(-1).content)).toContain(`report ${i - 1}:`);
    // both stages ran: elided stubs, then summaries at step boundaries (with the in-turn note)
    const last = st.agent.at(-1);
    expect(JSON.stringify(st.agent.map((b) => b.messages))).toContain("elided to save context");
    expect(st.summaries).toBeGreaterThan(0);
    expect(last.messages[0].content).toContain("summary ");
    expect(last.messages[0].content).toContain("The user's request for this task is repeated verbatim as the first message below");
    const steps = await h.t.database.db.select().from(runSteps).where(eq(runSteps.runId, runIdOf(r.events)));
    const compacted = steps.filter((s) => s.kind === "compacted").map((s) => s.payload as any);
    expect(compacted.some((p) => p.elidedMessages > 0)).toBe(true);
    expect(compacted.some((p) => p.summarizedMessages > 0)).toBe(true);
    expect(steps.some((s) => s.kind === "compaction_failed")).toBe(false);
    const [conv] = await h.t.database.db.select().from(conversations).where(eq(conversations.id, convOf(r.events)));
    expect(conv.summaryUpTo).toBeTruthy();
    expect(conv.elidedUpTo).toBeTruthy();
    // stored messages are intact: every tool result keeps its full output
    const msgs = (await h.client().get(`/conversations/${conv.id}/messages`)).body.messages;
    const results = msgs.filter((m: any) => m.role === "tool").map((m: any) => String(m.parts[0].result));
    expect(results).toHaveLength(40);
    expect(results.every((t: string) => t.length > OUTPUT_CHARS)).toBe(true);
  }, 60_000);

  it("繼續執行 after the token cap grants a fresh allowance: each continue runs several steps until the task finishes", async () => {
    const c = h.client();
    await c.req("PUT", "/permissions/mode", { scope: "global", mode: "full" });
    const CAP = 30_000;
    await c.req("PUT", "/settings/agent", { fullModeCaps: { maxSteps: null, maxTokens: CAP, maxCostUsd: null } });
    const { st, script } = longTask(40);
    h.script = script;
    let r = await drive(await h.chat({ content: REQUEST, maxSteps: 200 }));
    const runId = runIdOf(r.events);
    let stops = 0;
    while ((lastEvent(r.events) as any).reason === "full_mode_token_cap") {
      stops++;
      expect(stops).toBeLessThan(25);
      // no single step used the whole allowance, so there is no "last step alone" note
      expect(lastEvent(r.events)).toEqual({ type: "done", status: "completed", reason: "full_mode_token_cap", limit: CAP });
      const before = st.agent.length;
      r = await drive(await h.chat({ runId, action: "continue" }));
      expect(st.agent.length - before).toBeGreaterThan(1);
    }
    expect(stops).toBeGreaterThan(1);
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed", reason: "stop" });
    expect(st.agent).toHaveLength(41);
  }, 60_000);
});
