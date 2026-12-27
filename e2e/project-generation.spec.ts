/**
 * 0.4.0 per-project model parameters in the browser: the project's Settings tab saves a temperature (and the other
 * fields stay "provider default"), the value survives a reload, project conversations send it while blank fields are
 * not sent, and the composer's reasoning selector defaults to "project setting".
 */
import { expect, test, type Page } from "@playwright/test";
import { api, createProject, ensureSetup, MOCK_LLM } from "./support/setup";

async function send(page: Page, text: string) {
  const box = page.getByPlaceholder(/輸入訊息/);
  await expect(box).toBeEnabled();
  await box.fill(text);
  await box.press("Enter");
}

const paramsFor = async (prompt: string) => (await (await fetch(`${MOCK_LLM}/params?prompt=${encodeURIComponent(prompt)}`)).json()).params as Record<string, unknown>[];

test.beforeEach(async ({ page }) => {
  await ensureSetup(page);
});

test("project model parameters: temperature saves, persists after reload, and is sent; blanks are not", async ({ page }) => {
  const pid = await createProject(page, `參數專案 ${Date.now()}`);
  await page.goto(`/p/${pid}?tab=settings`);
  const card = page.getByTestId("project-model-parameters");
  await expect(card).toContainText("模型參數");
  await expect(card).toContainText("單次回覆輸出上限");
  await expect(card.locator("#gen-temperature")).toHaveValue("");
  await expect(card.locator("#gen-temperature")).toHaveAttribute("placeholder", "供應商預設");

  // out of range: refused in the browser, nothing saved
  await card.locator("#gen-temperature").fill("3");
  await card.getByRole("button", { name: "儲存模型參數" }).click();
  await expect(page.getByText("溫度必須是 0 到 2 之間的數字")).toBeVisible();
  expect((await api(page, `/projects/${pid}`)).generation).toBeNull();

  await card.locator("#gen-temperature").fill("0.2");
  await card.getByRole("button", { name: "儲存模型參數" }).click();
  await expect.poll(async () => (await api(page, `/projects/${pid}`)).generation).toEqual({ temperature: 0.2 });

  await page.reload();
  const again = page.getByTestId("project-model-parameters");
  await expect(again.locator("#gen-temperature")).toHaveValue("0.2");
  await expect(again.locator("#gen-top-p")).toHaveValue("");
  await expect(again.locator("#gen-max-tokens")).toHaveValue("");
  await expect(again.locator("#gen-effort")).toHaveValue("");

  // a conversation in the project sends temperature 0.2 and nothing for the blank fields
  await page.goto(`/?project=${pid}`);
  const prompt = `參數測試 ${Date.now()}`;
  await send(page, prompt);
  await expect.poll(async () => (await paramsFor(prompt)).length).toBeGreaterThan(0);
  expect((await paramsFor(prompt))[0]).toEqual({ temperature: 0.2 });
});

test("composer: in a project conversation the reasoning selector defaults to the project setting", async ({ page }) => {
  const provs: any[] = await api(page, "/providers?type=llm");
  const prov = provs.find((p) => p.name === "Mock LLM");
  await api(page, `/providers/${prov.id}/models`, "PUT", { models: [{ modelId: "mock-model", capabilities: { tools: true, reasoning: true } }] });
  try {
    const pid = await createProject(page, `思考專案 ${Date.now()}`);
    await api(page, `/projects/${pid}`, "PATCH", { generation: { reasoningEffort: "high" } });
    await page.goto(`/?project=${pid}`);
    const sel = page.getByLabel("思考強度");
    await expect(sel).toBeVisible();
    await expect(sel.locator("option").first()).toHaveText("思考：專案設定（高）");
    // outside a project it stays the plain default
    await page.goto("/");
    await expect(page.getByLabel("思考強度").locator("option").first()).toHaveText("思考：預設");
  } finally {
    await api(page, `/providers/${prov.id}/models`, "PUT", { models: [{ modelId: "mock-model", capabilities: { tools: true } }] });
  }
});
