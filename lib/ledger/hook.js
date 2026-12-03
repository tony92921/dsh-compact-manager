/**
 * Compaction counters for diagnostics.
 *
 * An earlier design installed the mechanical summarizer here by patching
 * `engine.summarize` on every engine it could find. That is gone: the Controller
 * owns `compactRegion` / `compactIfNeeded` / `compactNow` and calls
 * `foldSummary` directly, so a second hook on `summarize` would be unreachable
 * code that also made `/compact-manager status` report an engine count nobody could
 * act on. The live-engine count now comes from the Controller's own binding map.
 *
 * What survives is the part with lasting value: counting what each strategy did.
 *
 * Two properties the diagnostics pane depends on, and that a future change must
 * not break silently:
 *
 * - **Both strategies are counted.** An earlier revision only counted folds,
 *   which made the pane claim the model path never ran. `noteModel` exists so
 *   that the two halves of the plugin are equally visible.
 * - **Manual and `replaceDefault` folds stay separate.** They used to be summed
 *   into one cell, which hid whether `replaceDefault` had ever taken over an
 *   automatic path — the one thing that setting is judged by.
 *
 * The counters are process-scoped and in-memory: they start at zero on every
 * Host start and are shared by every session this process serves, which is what
 * the pane's group heading says.
 *
 * "Start at zero" was the original behaviour and is no longer literally true:
 * `hydrateFoldStats` loads a previous run's totals at startup and `setStatsSink`
 * registers a writer that persists every change, so the pane answers "has this
 * ever worked?" rather than only "did it work since 09:14?". The in-memory
 * block remains authoritative — persistence is a copy written behind it, and a
 * failed write never blocks a fold.
 */

const stats = {
  mechanicalFolds: 0,
  replacedFolds: 0,
  modelCompactions: 0,
  // Manual and automatic model runs split. The total above stays authoritative for
  // "did the model path ever run"; these two answer the follow-up questions the
  // total could not: whether the threshold ever fired on its own, and how much of
  // the spend was the user clicking a button.
  modelManual: 0,
  modelAuto: 0,
  modelFailures: 0,
  modelSavedTokens: 0,
  lastModelBefore: 0,
  lastModelAfter: 0,
  // When the last *non-model* fold finished, so the mechanical group can show a
  // "最近一次" row the way the model group already does.
  lastFoldAt: 0,
  lastFoldBefore: 0,
  lastFoldAfter: 0,
  // Total tokens saved by every non-model fold. Without this the mechanical group
  // had a "最近一次" span but no running total, so its 共省 cell could only show the
  // ingress-shaping number — a fold that saved 67k would sit next to "共省 0 tok"
  // whenever nothing had been reshaped yet.
  foldSavedTokens: 0,
  // Which model produced the last successful summary, and when. Kept as strings
  // because this is a process-wide counter block shared by every session: recording
  // "the last one that ran" answers "did the fallback fire?" without needing a
  // per-session table.
  lastModelProvider: "",
  lastModelId: "",
  lastModelEffort: "",
  lastModelAt: 0,
  // Set when model 1 failed and model 2 finished the job. Without this the pane
  // would show only the surviving model and hide that a fallback happened.
  lastModelFellBack: false,
  lastModelFailedProvider: "",
  lastModelFailedId: ""
};

/**
 * Called after any counter changes, so the Host can persist the block.
 *
 * A plain module-level hook rather than a parameter threaded through every
 * `note*` call: the call sites are inside compaction code that must not learn
 * about storage, and a missing sink (tests, the dsh-Go checker's stub host) is
 * a supported state in which nothing is written.
 *
 * The sink must not throw. `hook.js` is on the fold path, and a persistence
 * failure surfacing from `noteFold` would turn a completed fold into an error
 * the user sees.
 */
let statsSink = null;

/**
 * Install the persistence hook.
 *
 * @param sink - called with no arguments after each change, or `null` to detach.
 * @returns a disposer that detaches only if this sink is still the installed one.
 */
export function setStatsSink(sink) {
  statsSink = sink;
  return () => {
    if (statsSink === sink) statsSink = null;
  };
}

/** Notify the sink, swallowing anything it throws. */
function changed() {
  if (statsSink === null) return;
  try {
    statsSink();
  } catch {
    // Deliberately silent: the counters are a diagnostic copy, and the fold that
    // just completed is the thing the user is waiting on.
  }
}

/**
 * Record one completed fold.
 *
 * @param kind - `"manual"` for a user-requested fold, `"replaced"` when
 *   `replaceDefault` took over a path that would otherwise have called a model.
 *   Anything else is ignored: the counters feed a diagnostics pane, and an
 *   unrecognised label there would be a number nobody can interpret.
 * @param measure - optional `{ beforeTokens, afterTokens }` for the fold that just
 *   finished. The "最近一次" row needs both numbers; a caller that has no
 *   measurement still counts the fold and simply leaves the last-run line alone
 *   rather than recording a misleading zero.
 */
export function noteFold(kind, measure) {
  if (kind === "replaced") stats.replacedFolds += 1;
  else if (kind === "manual") stats.mechanicalFolds += 1;
  else return;
  if (measure) {
    const before = Math.max(0, Math.round(Number(measure.beforeTokens) || 0));
    const after = Math.max(0, Math.round(Number(measure.afterTokens) || 0));
    // Only a real measurement overwrites the previous one: a call without numbers
    // must not clear the row that is already showing a useful reading.
    if (before > 0) {
      stats.lastFoldBefore = before;
      stats.lastFoldAfter = after;
      stats.lastFoldAt = Date.now();
      // Clamped at zero for the same reason as the model total: a fold can return
      // a card longer than the region it replaced on a very short span, and a
      // negative saving reads as a bug rather than as a small region.
      stats.foldSavedTokens += Math.max(0, before - after);
    }
  }
  changed();
}

/**
 * Record one successful model compaction with its before/after measurements.
 *
 * `saved = before - after` is accumulated from the two absolute numbers rather
 * than passed in, so the pane's "saved" total and its "last run" line can never
 * disagree. Clamped at zero because a summarizer can hand back a card longer than
 * the region it replaced on a very short span, and a negative saving reads as a
 * bug rather than as a small region.
 *
 * @param beforeTokens - request estimate before the run.
 * @param afterTokens - request estimate after the run.
 * @param origin - `"manual"` when the user asked for it (popup button, command),
 *   `"auto"` when a threshold or overflow triggered it. The two are counted
 *   separately because they answer different questions: "is the automatic path
 *   working?" and "am I spending tokens by clicking this?". An unknown origin is
 *   counted in the total only, never in either bucket.
 */
export function noteModel(beforeTokens, afterTokens, origin) {
  const before = Math.max(0, Math.round(Number(beforeTokens) || 0));
  const after = Math.max(0, Math.round(Number(afterTokens) || 0));
  stats.modelCompactions += 1;
  if (origin === "manual") stats.modelManual += 1;
  else if (origin === "auto") stats.modelAuto += 1;
  stats.modelSavedTokens += Math.max(0, before - after);
  stats.lastModelBefore = before;
  stats.lastModelAfter = after;
  // `lastModelAt` is deliberately NOT set here: `noteModelTarget` runs next in the
  // same commit and stamps the moment the model identity was known. Setting it in
  // both places would make the timestamp depend on call order for no gain.
  changed();
}

/**
 * Record one failed model compaction.
 *
 * Separate from `noteModel` on purpose: a run that threw never produced an
 * after-token measurement, so folding it into the success counter would make the
 * saved-token total depend on how often the summarizer happened to fail.
 */
export function noteModelFailure() {
  stats.modelFailures += 1;
  changed();
}

/**
 * Record which model produced one successful summary.
 *
 * Called from `noteModel`'s call site with the model that actually answered, which
 * on a fallback run is model 2, not the configured model 1. The provider/model pair
 * is stored verbatim rather than as one joined string so the pane can render it
 * consistently with the settings page.
 *
 * @param info - `{ provider, model, reasoningEffort?, fellBack?, failedProvider?, failedModel? }`.
 */
export function noteModelTarget(info = {}) {
  stats.lastModelProvider = String(info.provider ?? "");
  stats.lastModelId = String(info.model ?? "");
  stats.lastModelEffort = String(info.reasoningEffort ?? "");
  stats.lastModelAt = Date.now();
  stats.lastModelFellBack = info.fellBack === true;
  stats.lastModelFailedProvider = String(info.failedProvider ?? "");
  stats.lastModelFailedId = String(info.failedModel ?? "");
  changed();
}

/** Snapshot of every counter. */
export function hookStats() {
  return {
    mechanicalFolds: stats.mechanicalFolds,
    replacedFolds: stats.replacedFolds,
    modelCompactions: stats.modelCompactions,
    modelManual: stats.modelManual,
    modelAuto: stats.modelAuto,
    modelFailures: stats.modelFailures,
    modelSavedTokens: stats.modelSavedTokens,
    lastModelBefore: stats.lastModelBefore,
    lastModelAfter: stats.lastModelAfter,
    lastFoldAt: stats.lastFoldAt,
    lastFoldBefore: stats.lastFoldBefore,
    lastFoldAfter: stats.lastFoldAfter,
    foldSavedTokens: stats.foldSavedTokens,
    lastModelProvider: stats.lastModelProvider,
    lastModelId: stats.lastModelId,
    lastModelEffort: stats.lastModelEffort,
    lastModelAt: stats.lastModelAt,
    lastModelFellBack: stats.lastModelFellBack,
    lastModelFailedProvider: stats.lastModelFailedProvider,
    lastModelFailedId: stats.lastModelFailedId
  };
}

/** Test seam: reset the counters. */
export function resetFoldStats() {
  for (const key of Object.keys(stats)) {
    // Reset by type: numbers to zero, strings to empty, so the snapshot keeps a
    // stable shape across tests that assert on it.
    stats[key] = typeof stats[key] === "boolean" ? false : typeof stats[key] === "string" ? "" : 0;
  }
}

/**
 * Load counters read from disk into the live block.
 *
 * Every field is coerced to the type the in-memory block already uses, and
 * anything unrecognised is dropped. The file is user-reachable and survives
 * upgrades, so a stale or hand-edited document must not be able to install a
 * string where the pane renders a number — that would throw during render and
 * unmount the whole settings dialog.
 *
 * Unlike the `note*` functions this does not notify the sink: hydrating is
 * reading what the sink already wrote, and echoing it back would rewrite the
 * file on every startup for no change.
 *
 * @param counters - the block from `readStats`, possibly `null`.
 * @returns the keys actually applied, for logging.
 */
export function hydrateFoldStats(counters) {
  if (!counters || typeof counters !== "object") return [];
  const applied = [];
  for (const [key, current] of Object.entries(stats)) {
    if (!(key in counters)) continue;
    const value = counters[key];
    if (typeof current === "boolean") {
      if (typeof value !== "boolean") continue;
      stats[key] = value;
    } else if (typeof current === "string") {
      if (typeof value !== "string") continue;
      stats[key] = value;
    } else {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      // Counters are non-negative by construction; a negative total can only come
      // from a corrupt file and would render as a nonsensical "-3 folds".
      stats[key] = Math.max(0, value);
    }
    applied.push(key);
  }
  return applied;
}

