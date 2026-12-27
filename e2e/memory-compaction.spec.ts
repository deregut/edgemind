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
