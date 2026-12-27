/**
 * Compaction visibility (0.4.3): inline notices in the chat timeline for every compaction attempt (automatic, after a
 * provider overflow rejection, 壓縮現在), a live "compacting…" line, and the context usage indicator above the composer
 * (last call's tokens / effective window, like Claude Code's /context and OpenCode's footer) with collapsible details:
 * each model call's tokens, the window, the threshold, and misconfiguration (compaction off, unknown context length).
 */
import { useState } from "react";
import { AlertTriangle, ChevronDown, ChevronUp, Gauge, Loader2, Minimize2 } from "lucide-react";
import type { CompactionNoticeDTO, CompactionSource, ContextUsageDTO } from "@edgemind/shared";
import { getLocale, t } from "@/i18n";

const fmt = (n: number) => Math.round(n).toLocaleString(getLocale());

/** Settings as they apply to the conversation's model (GET /conversations/:id/context). */
export interface ContextSettingsDTO {
  window: number;
  budget: number;
  contextLength: number | null;
  contextLengthKnown: boolean;
  learnedWindow?: number | null;
  defaultContextTokens: number;
  maxContextTokens: number | null;
  threshold: number;
  compactionEnabled: boolean;
}

export interface ContextInfo {
  settings: ContextSettingsDTO;
  usage: ContextUsageDTO | null;
  calls: ContextUsageDTO[];
}

const sourceLabel = (s: CompactionSource) => (s === "manual" ? t("compaction.sourceManual") : s === "overflow" ? t("compaction.sourceOverflow") : t("compaction.sourceAuto"));

function reasonText(reason: string | undefined): string | null {
  switch (reason) {
    case undefined:
      return null;
    case "nothing_to_cut":
      return t("compaction.reasonNothingToCut");
    case "still_over_budget":
      return t("compaction.reasonStillOverBudget");
    case "summary_failed":
      return t("compaction.reasonSummaryFailed");
    case "thrashing":
      return t("compaction.reasonThrashing");
    case "disabled":
      return t("compaction.reasonDisabled");
    default:
      return t("compaction.reasonError");
  }
}

/** Title and detail line of a notice, in the reader's language. */
export function noticeLines(n: CompactionNoticeDTO): { title: string; detail: string; reason: string | null } {
  const title = n.ok ? t("compaction.done") : n.elidedMessages || n.summarizedMessages ? t("compaction.partial") : t("compaction.failed");
  const parts: string[] = [];
  if (n.elidedMessages) parts.push(t("compaction.elided", { n: n.elidedMessages }));
  if (n.summarizedMessages) parts.push(t("compaction.summarized", { n: n.summarizedMessages }));
  let detail = parts.join(t("compaction.partsSeparator"));
  if (typeof n.beforeTokens === "number") {
    const tokens = typeof n.afterTokens === "number"
      ? t("compaction.tokens", { before: fmt(n.beforeTokens), after: fmt(n.afterTokens) })
      : t("compaction.tokensBefore", { before: fmt(n.beforeTokens) });
    detail = detail ? `${detail}${t("compaction.clauseSeparator")}${tokens}` : tokens;
  }
  return { title, detail, reason: reasonText(n.reason) };
}

export function CompactionNotice({ n }: { n: CompactionNoticeDTO }) {
  const { title, detail, reason } = noticeLines(n);
  const failed = !n.ok;
  return (
    <div
      role={failed ? "alert" : "note"}
      data-testid="compaction-notice"
      data-ok={n.ok ? "true" : "false"}
      data-source={n.source}
      className={failed
        ? "my-2 rounded-lg border border-red-500/50 bg-red-500/5 p-2 text-xs text-red-800 dark:text-red-300"
        : "my-2 rounded-lg border border-violet-500/40 bg-violet-500/5 p-2 text-xs text-violet-800 dark:text-violet-300"}
    >
      <div className="flex items-center gap-1.5 font-medium">
        {failed ? <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> : <Minimize2 className="h-3.5 w-3.5 shrink-0" />}
        <span>{title}</span>
        <span className="font-normal opacity-70">· {sourceLabel(n.source)}</span>
      </div>
      {detail && <div className="mt-0.5">{detail}</div>}
      {reason && <div className="mt-0.5">{reason}</div>}
      {n.error && <div className="mt-0.5 break-words font-mono opacity-90">{n.error}</div>}
      {typeof n.budget === "number" && typeof n.window === "number" && (
        <div className="mt-0.5 opacity-70">{t("compaction.threshold", { budget: fmt(n.budget), window: fmt(n.window) })}</div>
      )}
    </div>
  );
}

export function CompactingLine({ source }: { source: CompactionSource }) {
  return (
    <div data-testid="compacting" className="my-2 flex items-center gap-1.5 text-xs text-violet-700 dark:text-violet-300">
      <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t("compaction.running")} <span className="opacity-70">· {sourceLabel(source)}</span>
    </div>
  );
}

const pct = (tokens: number, window: number) => (window > 0 ? Math.round((tokens / window) * 100) : 0);

/** The compact usage line above the composer, with its details panel. */
export function ContextMeter({ info, live, onOpen }: { info: ContextInfo | null; live: ContextUsageDTO | null; onOpen(): void }) {
  const [open, setOpen] = useState(false);
  if (!info && !live) return null;
  const s = info?.settings;
  const usage = live ?? info?.usage ?? null;
  const window = usage?.window ?? s?.window ?? 0;
  const budget = usage?.budget ?? s?.budget ?? 0;
  const enabled = usage?.compactionEnabled ?? s?.compactionEnabled ?? true;
  const known = usage ? usage.contextLength !== null || !!usage.learnedWindow : s?.contextLengthKnown ?? true;
  const warn = !enabled || !known;
  const over = usage && budget > 0 && usage.tokens >= budget;
  const label = usage
    ? `${t("context.usage", { tokens: fmt(usage.tokens), window: fmt(window), percent: pct(usage.tokens, window) })}${usage.estimated ? t("context.estimatedSuffix") : ""}`
    : t("context.noUsageYet");
  const calls = info?.calls ?? [];
  return (
    <div className="mb-1.5 text-xs text-muted-foreground" data-testid="context-meter">
      <button
        type="button"
        className="flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-accent hover:text-foreground"
        aria-expanded={open}
        onClick={() => { if (!open) onOpen(); setOpen(!open); }}
      >
        <Gauge className="h-3.5 w-3.5" />
        <span>{label}</span>
        {budget > 0 && <span className="opacity-70">· {t("context.threshold", { budget: fmt(budget) })}</span>}
        {over && <span className="text-amber-600 dark:text-amber-400">· {t("context.overThreshold")}</span>}
        {warn && <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" aria-label={t("context.misconfigured")} />}
        {open ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
      </button>
      {open && (
        <div className="mt-1 space-y-1.5 rounded-lg border p-2" data-testid="context-details">
          {!enabled && <div className="text-amber-700 dark:text-amber-400" data-testid="context-compaction-off">{t("context.compactionOffWarning")}</div>}
          {!known && <div className="text-amber-700 dark:text-amber-400" data-testid="context-unknown-length">{t("context.unknownLengthWarning", { tokens: fmt(usage?.defaultContextTokens ?? s?.defaultContextTokens ?? 0) })}</div>}
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
            <dt>{t("context.modelContextLength")}</dt>
            <dd>{(usage?.contextLength ?? s?.contextLength) != null
              ? fmt((usage?.contextLength ?? s?.contextLength)!)
              : (usage?.learnedWindow ?? s?.learnedWindow)
                ? t("context.learnedWindow", { tokens: fmt((usage?.learnedWindow ?? s?.learnedWindow)!) })
                : t("context.unknownUsesDefault", { tokens: fmt(usage?.defaultContextTokens ?? s?.defaultContextTokens ?? 0) })}</dd>
            <dt>{t("context.maxContextTokens")}</dt>
            <dd>{(usage ? usage.maxContextTokens : s?.maxContextTokens) ? fmt((usage ? usage.maxContextTokens : s?.maxContextTokens)!) : t("context.noCap")}</dd>
            <dt>{t("context.effectiveWindow")}</dt>
            <dd>{fmt(window)}</dd>
            <dt>{t("context.budget")}</dt>
            <dd>{t("context.budgetValue", { budget: fmt(budget), percent: Math.round((usage?.threshold ?? s?.threshold ?? 0) * 100) })}</dd>
            <dt>{t("context.compaction")}</dt>
            <dd>{enabled ? t("context.compactionOn") : t("context.compactionOff")}</dd>
          </dl>
          <div>
            <div className="mb-0.5 font-medium">{t("context.calls")}</div>
            {calls.length ? (
              <table className="w-full text-right tabular-nums" data-testid="context-calls">
                <thead>
                  <tr className="opacity-70">
                    <th className="text-left font-normal">{t("context.colStep")}</th>
                    <th className="font-normal">{t("context.colInput")}</th>
                    <th className="font-normal">{t("context.colCached")}</th>
                    <th className="font-normal">{t("context.colOutput")}</th>
                    <th className="font-normal">{t("context.colTotal")}</th>
                    <th className="font-normal">{t("context.colPercent")}</th>
                  </tr>
                </thead>
                <tbody>
                  {calls.slice(-30).map((c, i) => (
                    <tr key={`${c.runId}-${c.step}-${i}`} className={c.tokens >= c.budget ? "text-amber-700 dark:text-amber-400" : ""}>
                      <td className="text-left">{c.step ?? "–"}</td>
                      <td>{fmt(c.inputTokens)}</td>
                      <td>{c.cachedInputTokens ? fmt(c.cachedInputTokens) : "–"}</td>
                      <td>{fmt(c.outputTokens)}</td>
                      <td>{fmt(c.tokens)}{c.estimated ? "*" : ""}</td>
                      <td>{pct(c.tokens, c.window)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <div className="opacity-70">{t("context.noCalls")}</div>}
            {calls.some((c) => c.estimated) && <div className="mt-0.5 opacity-70">{t("context.estimatedNote")}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
