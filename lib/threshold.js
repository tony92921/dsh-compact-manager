/**
 * The automatic-pressure trigger, in one place.
 *
 * compaction-basic (DSH 0.4.0-rc.1) decides "is the context full enough to
 * compact" from two limits, and the useful question is never any single one of
 * them — it is *at which token count does a compaction start, and which limit
 * set it*:
 *
 *     threshold       = min( window × ratio , window − headroom )
 *     message budget  = window − reserved output
 *     retained tail   = message budget × retainRatio
 *
 * The trigger no longer deducts the output reservation. The message budget is
 * kept for this plugin's own retained-tail selection, which is independent of
 * the official 0.4 quote-in-checkpoint retention.
 *
 * The two candidates are why the same 90% does not mean the same thing on two
 * models. `headroomTokens` is an absolute number (32768 by default), so on a
 * large window the ratio wins, while on a small window headroom cuts in first:
 *
 * | window     | threshold          |
 * |------------|--------------------|
 * | 1,000,000  | 900,000  (90%)     |
 * | 200,000    | 167,232  (83.6%)   |
 * | 131,072    | 98,304   (75%)     |
 *
 * That table is the reason this module returns `cappedBy` rather than a bare
 * number: a trigger that fires at 75% of a small window is not a bug, but it is
 * unreadable without knowing that the fixed headroom, not the ratio, decided it.
 *
 * This function is the single implementation. The Host enforces it when the
 * plugin takes over the trigger, and the settings page renders it from the same
 * code over HTTP rather than recomputing a display copy that could drift.
 */

import { hostText } from "./host-messages.js";

/** Bounds the Config schema and the settings form both use. */
export const LIMITS = {
  ratio: { min: 0.1, max: 0.95 },
  headroom: { min: 0, max: 400000 },
  retain: { min: 0.02, max: 0.5 }
};

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Price one automatic-compaction trigger.
 *
 * @param contextWindow - the conversation model's capacity, in tokens.
 * @param reservedTokens - output tokens the routed request reserves.
 * @param settings - `{ thresholdRatio, headroomTokens, retainRatio }`.
 * @returns A resolved spec. `known: false` with a `reason` means the inputs
 *   cannot produce a trigger at all — a missing window, or a headroom that eats
 *   the whole budget, which is a configuration error the caller must surface
 *   instead of silently never compacting.
 */
export function resolveThreshold(contextWindow, reservedTokens, settings = {}) {
  const window = Number(contextWindow);
  const reserved = Math.max(0, Math.round(Number(reservedTokens) || 0));
  const ratio = clamp(settings.thresholdRatio, LIMITS.ratio.min, LIMITS.ratio.max, 0.9);
  const headroom = Math.round(clamp(settings.headroomTokens, LIMITS.headroom.min, LIMITS.headroom.max, 32768));
  const retainRatio = clamp(settings.retainRatio, LIMITS.retain.min, LIMITS.retain.max, 0.16);

  if (!Number.isFinite(window) || window <= 0) {
    return { known: false, reason: "no-window", contextWindow: 0, thresholdRatio: ratio, headroomTokens: headroom, retainRatio };
  }
  const messageBudget = window - reserved;
  if (messageBudget <= 0) {
    return {
      known: false,
      reason: "reserved-over-window",
      contextWindow: window,
      reservedTokens: reserved,
      thresholdRatio: ratio,
      headroomTokens: headroom,
      retainRatio
    };
  }
  // 0.4.0-rc.1 stops deducting the output reservation from the pressure trigger.
  const pressureBudget = window - headroom;
  if (pressureBudget <= 0) {
    return {
      known: false,
      reason: "headroom-over-budget",
      contextWindow: window,
      reservedTokens: reserved,
      messageBudget,
      thresholdRatio: ratio,
      headroomTokens: headroom,
      retainRatio
    };
  }

  const byRatio = Math.floor(window * ratio);
  const byHeadroom = pressureBudget;
  const thresholdTokens = Math.min(byRatio, byHeadroom);
  const cappedBy = byHeadroom < byRatio ? "headroom" : "ratio";
  const thresholdPercent = (thresholdTokens / window) * 100;

  // A retained tail that reaches the threshold would swallow the entire compactable
  // region, and `selectCompactableRange` would then refuse every time — a plugin
  // that looks enabled and never compacts. Clamping keeps the configured ratio as
  // the intent and reports the adjustment instead of silently doing nothing.
  let retainTokens = Math.floor(messageBudget * retainRatio);
  const retainClamped = retainTokens >= thresholdTokens;
  if (retainClamped) retainTokens = Math.floor(thresholdTokens / 2);

  return {
    known: true,
    contextWindow: window,
    reservedTokens: reserved,
    messageBudget,
    headroomTokens: headroom,
    thresholdRatio: ratio,
    retainRatio,
    byRatio,
    byHeadroom,
    thresholdTokens,
    thresholdPercent,
    cappedBy,
    retainTokens,
    retainClamped
  };
}

/** Human-readable explanation of a resolved spec, without changing its reason codes. */
export function describeThreshold(spec, locale) {
  if (!spec || spec.known === false) {
    const reason = spec?.reason === "no-window" ? "thresholdNoWindow"
      : spec?.reason === "headroom-over-budget" ? "thresholdHeadroomLimit"
      : spec?.reason === "reserved-over-window" ? "thresholdOutputLimit"
      : "thresholdNoData";
    return hostText(locale, "thresholdUnavailable", { cause: hostText(locale, reason, spec) });
  }
  const values = {
    ...spec,
    thresholdPercent: spec.thresholdPercent.toFixed(1),
    ratio: (spec.thresholdRatio * 100).toFixed(0),
    retain: (spec.retainRatio * 100).toFixed(0)
  };
  return ["thresholdHeadline", "thresholdFormula", "thresholdRetain"].map((key) => hostText(locale, key, values)).join("\n");
}
