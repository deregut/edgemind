import { afterEach, describe, expect, it } from "vitest";
import type { CompactionNoticeDTO } from "@edgemind/shared";
import { loadLocale } from "@/i18n";
import { noticeLines } from "./Compaction";

afterEach(async () => {
  await loadLocale("zh-TW");
});

const base: CompactionNoticeDTO = { id: "n1", at: "2026-12-26T00:00:00Z", source: "auto", ok: true, anchorId: "m1", runId: "r1" };

describe("compaction notices (0.4.3)", () => {
  it("success: what was cleared / summarized and the token change, in the reader's language", async () => {
    await loadLocale("zh-TW");
    const n = { ...base, elidedMessages: 3, summarizedMessages: 12, beforeTokens: 171_000, afterTokens: 48_500 };
    const l = noticeLines(n);
    expect(l.title).toBe("對話已壓縮");
    expect(l.detail).toBe("省略 3 則舊工具輸出／摘要 12 則訊息，約 171,000 → 48,500 tokens");
    expect(l.reason).toBeNull();
    await loadLocale("en");
    expect(noticeLines(n)).toMatchObject({ title: "Conversation compacted", detail: "cleared 3 old tool outputs / summarized 12 messages, about 171,000 → 48,500 tokens" });
    expect(noticeLines({ ...n, elidedMessages: 1, summarizedMessages: undefined }).detail).toBe("cleared 1 old tool output, about 171,000 → 48,500 tokens");
  });

  it("failure and partial: visibly marked, with the reason", async () => {
    await loadLocale("zh-TW");
    expect(noticeLines({ ...base, ok: false, reason: "summary_failed", error: "HTTP 500", beforeTokens: 9000 })).toEqual({
      title: "對話壓縮失敗", detail: "約 9,000 tokens", reason: "摘要模型失敗，較早的內容沒有被摘要。",
    });
    expect(noticeLines({ ...base, ok: false, reason: "still_over_budget", elidedMessages: 2 }).title).toBe("對話已部分壓縮");
    expect(noticeLines({ ...base, ok: false, reason: "nothing_to_cut" }).reason).toContain("沒有可省略");
    expect(noticeLines({ ...base, ok: false, reason: "something_new" }).reason).toBe("壓縮時發生錯誤。");
  });
});
