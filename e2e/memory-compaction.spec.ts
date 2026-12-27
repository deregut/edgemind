/**
 * 0.4.2: Settings → 記憶 → compaction has the optional "工作上下文上限" (compaction.maxContextTokens): 200,000 by
 * default, blank = no cap, saved on blur and still there after a reload.
 */
import { expect, test } from "@playwright/test";
import { api, ensureSetup } from "./support/setup";

test.beforeEach(async ({ page }) => {
  await ensureSetup(page);
});

test.afterEach(async ({ page }) => {
  const s = await api(page, "/settings/memory");
  await api(page, "/settings/memory", "PUT", { ...s, compaction: { ...s.compaction, maxContextTokens: 200_000 } });
});

test("max working context: default 200,000, a new value and blank (no cap) are saved and survive a reload", async ({ page }) => {
  await page.goto("/settings?tab=memory");
  const field = page.getByLabel("工作上下文上限（token）");
  await expect(field).toHaveValue("200000");
  await expect(page.getByText("留空表示只依比例計算")).toBeVisible();

  await field.fill("64000");
  await field.blur();
  await expect.poll(async () => (await api(page, "/settings/memory")).compaction.maxContextTokens).toBe(64000);
  await page.reload();
  await expect(page.getByLabel("工作上下文上限（token）")).toHaveValue("64000");

  await page.getByLabel("工作上下文上限（token）").fill("");
  await page.getByLabel("工作上下文上限（token）").blur();
  await expect.poll(async () => (await api(page, "/settings/memory")).compaction.maxContextTokens).toBeNull();
  await page.reload();
  await expect(page.getByLabel("工作上下文上限（token）")).toHaveValue("");
  await expect(page.getByLabel("工作上下文上限（token）")).toHaveAttribute("placeholder", "不設上限");
});

/**
 * 0.4.3: compaction is visible in the chat. The mock model reports 45,000 prompt tokens on the third step of a
 * 壓縮測試 / 壓縮失敗 prompt; with a 60,000-token model that is over the threshold, so the next step compacts first.
 */
async function useWindow(page: import("@playwright/test").Page, contextLength: number) {
  const provs: any[] = await api(page, "/providers?type=llm");
  const prov = provs.find((p) => p.name === "Mock LLM");
  await api(page, `/providers/${prov.id}/models`, "PUT", { models: [{ modelId: "mock-model", capabilities: { tools: true }, contextLength }] });
  const s = await api(page, "/settings/memory");
  await api(page, "/settings/memory", "PUT", { ...s, compaction: { ...s.compaction, enabled: true } });
}

async function send(page: import("@playwright/test").Page, text: string) {
  const box = page.getByPlaceholder(/輸入訊息/);
  await expect(box).toBeEnabled();
  await box.fill(text);
  await box.press("Enter");
}

test("an automatic compaction shows 「對話已壓縮」 in the chat (live and after a reload) and the context usage line", async ({ page }) => {
  await useWindow(page, 60_000);
  await page.goto("/");
  await send(page, `壓縮測試 ${Date.now()}`);
  await expect(page.getByText("壓縮測試完成。")).toBeVisible();
  const notice = page.getByTestId("compaction-notice");
  await expect(notice).toHaveCount(1);
  await expect(notice).toHaveAttribute("data-ok", "true");
  await expect(notice).toContainText("對話已壓縮");
  await expect(notice).toContainText("省略");
  await expect(notice).toContainText("tokens");
  // context usage above the composer, with the per-call details
  const meter = page.getByTestId("context-meter");
  await expect(meter).toContainText("上下文");
  await meter.getByRole("button").first().click();
  await expect(page.getByTestId("context-details")).toContainText("60,000");
  await expect(page.getByTestId("context-calls").locator("tbody tr")).toHaveCount(4);

  await page.reload();
  await expect(page.getByTestId("compaction-notice")).toHaveCount(1);
  await expect(page.getByTestId("compaction-notice")).toContainText("對話已壓縮");
});

test("a failed compaction is shown, visibly marked, with the error; 壓縮現在 shows its result the same way", async ({ page }) => {
  await useWindow(page, 60_000);
  await page.goto("/");
  await send(page, `壓縮失敗 ${Date.now()}`);
  await expect(page.getByText("壓縮測試完成。")).toBeVisible();
  const failed = page.locator('[data-testid="compaction-notice"][data-ok="false"]');
  await expect(failed).toHaveCount(1);
  await expect(failed).toContainText("對話壓縮失敗");
  await expect(failed).toContainText("摘要模型失敗");
  await expect(failed).toContainText("mock summarizer failure");
  await page.reload();
  await expect(page.locator('[data-testid="compaction-notice"][data-ok="false"]')).toHaveCount(1);

  // manual: a fresh conversation, then ⋯ → 壓縮現在 (the mock summarizer succeeds for prompts without 壓縮失敗)
  await page.goto("/");
  await send(page, `壓縮測試 手動 ${Date.now()}`);
  await expect(page.getByText("壓縮測試完成。")).toBeVisible();
  await page.getByRole("button", { name: "匯出" }).click();
  await page.getByTestId("compact-now").click();
  const manual = page.locator('[data-testid="compaction-notice"][data-source="manual"]');
  await expect(manual).toHaveCount(1);
  await expect(manual).toContainText("手動");
});

test("compaction off and an unknown context length are flagged in the context details", async ({ page }) => {
  const s = await api(page, "/settings/memory");
  await api(page, "/settings/memory", "PUT", { ...s, compaction: { ...s.compaction, enabled: false } });
  try {
    await page.goto("/");
    await send(page, `步數測試 診斷 ${Date.now()}`);
    await expect(page.getByText("步數測試完成。")).toBeVisible();
    await page.getByTestId("context-meter").getByRole("button").first().click();
    await expect(page.getByTestId("context-compaction-off")).toBeVisible();
    await expect(page.getByTestId("context-unknown-length")).toBeVisible();
    await expect(page.getByTestId("context-details")).toContainText("未設定（使用預設");
  } finally {
    await api(page, "/settings/memory", "PUT", { ...s, compaction: { ...s.compaction, enabled: true } });
  }
});
