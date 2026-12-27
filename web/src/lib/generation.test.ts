import { describe, expect, it } from "vitest";
import { formToGeneration, generationToForm } from "./generation";

const blank = { temperature: "", topP: "", maxTokens: "", reasoningEffort: "", reasoningBudgetTokens: "" };

describe("project model parameters form", () => {
  it("all blank → null (provider defaults, nothing sent)", () => {
    expect(formToGeneration(blank)).toEqual({ ok: true, value: null });
    expect(formToGeneration({ ...blank, temperature: "   " })).toEqual({ ok: true, value: null });
  });

  it("keeps only filled fields; 0 is a value", () => {
    expect(formToGeneration({ ...blank, temperature: "0", maxTokens: "4096" })).toEqual({ ok: true, value: { temperature: 0, maxTokens: 4096 } });
    expect(formToGeneration({ temperature: "0.7", topP: "1", maxTokens: "1000000", reasoningEffort: "minimal", reasoningBudgetTokens: "2048" })).toEqual({
      ok: true, value: { temperature: 0.7, topP: 1, maxTokens: 1_000_000, reasoningEffort: "minimal", reasoningBudgetTokens: 2048 },
    });
  });

  it("rejects out-of-range / non-numeric values with the field's error key", () => {
    expect(formToGeneration({ ...blank, temperature: "2.1" })).toEqual({ ok: false, error: "project.generationTemperatureRange" });
    expect(formToGeneration({ ...blank, temperature: "abc" })).toEqual({ ok: false, error: "project.generationTemperatureRange" });
    expect(formToGeneration({ ...blank, topP: "-0.1" })).toEqual({ ok: false, error: "project.generationTopPRange" });
    expect(formToGeneration({ ...blank, maxTokens: "0" })).toEqual({ ok: false, error: "project.generationMaxTokensRange" });
    expect(formToGeneration({ ...blank, maxTokens: "10.5" })).toEqual({ ok: false, error: "project.generationMaxTokensRange" });
    expect(formToGeneration({ ...blank, maxTokens: "1000001" })).toEqual({ ok: false, error: "project.generationMaxTokensRange" });
    expect(formToGeneration({ ...blank, reasoningBudgetTokens: "-1" })).toEqual({ ok: false, error: "project.generationBudgetRange" });
  });

  it("round-trips a stored set", () => {
    const g = { temperature: 0.2, topP: 0.9, maxTokens: 800, reasoningEffort: "high" as const, reasoningBudgetTokens: 4000 };
    expect(formToGeneration(generationToForm(g))).toEqual({ ok: true, value: g });
    expect(generationToForm(null)).toEqual(blank);
  });
});
