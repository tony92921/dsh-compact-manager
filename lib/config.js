/**
 * One Config schema for the whole plugin.
 *
 * Two subsystems contribute fields: the model path owns the compaction model
 * and its rescue policy, the mechanical path owns the ingress shaper and the
 * fold. They share one object because a Cordis plugin gets exactly one Config
 * schema, and the settings page renders that schema's fields.
 *
 * Field order is the order the settings page shows them, and it groups
 * the two halves: saviour model first (what most users open the page for),
 * then ingress shaping, then the mechanical fold.
 */

import z from "@deepseek-ai/schemastery";
import { buildObjectEnvelope } from "./ledger/schema-envelope.js";
import { MAX_EXTRA_PROMPT } from "./prompts.js";

export const PACKAGE = "dsh-compact-manager";
export const SERVICE = "compactManager";
export const NS = PACKAGE;
/** Kept in sync with package.json by a test. */
export const VERSION = "1.2.0";

export const DEFAULTS = {
  // --- saviour (model) half -------------------------------------------------
  enabled: true,
  mode: "rescue",
  provider: "",
  model: "",
  reasoningEffort: "",
  // --- fallback model -------------------------------------------------------
  // Model 2 is tried when model 1 fails. Empty by default, which means "no
  // fallback" — the plugin must never invent a second target the user did not pick.
  fallbackProvider: "",
  fallbackModel: "",
  fallbackReasoningEffort: "",
  // How many recorded official failures before the rescue path takes over, in
  // `rescue` mode. This is a plugin policy; compaction-basic's own retry policy is
  // separate and changed in DSH 0.4.
  rescueAfterFailures: 2,
  // Supplementary requirements for each model path, kept separate: the
  // built-in path places them before DSH's instruction, the rescue path
  // appends them after SUMMARY_PROMPT. Empty means no extra text is sent.
  officialExtraPrompt: "",
  rescueExtraPrompt: "",
  // --- automatic trigger ----------------------------------------------------
  // The trigger defaults track compaction-basic in DSH 0.4.0-rc.1: threshold
  // ratio 0.9 and headroom 32768. The trigger no longer deducts the request's
  // output reservation. `retainRatio` sizes this plugin's own retained raw tail
  // and is not the official quoteRatio (0.4 quotes recent dialogue in the
  // checkpoint by default instead of keeping a raw tail). They live here rather
  // than being read off the engine because the engine's config is frozen at
  // construction and cannot be edited from a settings page.
  thresholdOverride: true,
  thresholdRatio: 0.9,
  headroomTokens: 32768,
  retainRatio: 0.16,
  // --- ledger (mechanical) half ---------------------------------------------
  ingress: true,
  snapImages: false,
  imagePixelBudget: 640000,
  minSnapTokens: 3000,
  savingsRatio: 0.85,
  confirmFold: true,
  replaceDefault: false,
  engine: "auto"
};

/** Engine choices accepted by `/compact-manager` and the `engine` setting. */
export const ENGINES = ["auto", "ledger", "saviour"];
export const MODES = ["rescue", "direct"];

function bool(value, fallback) {
  if (value === true || value === false) return value;
  return fallback;
}

function intInRange(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function ratio(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n < 0.05) return 0.05;
  if (n > 1) return 1;
  return n;
}

/**
 * Clamp the trigger ratio.
 *
 * The floor is 10%, not 0: a trigger under that fires before the conversation has
 * accumulated anything worth compacting, and the summarizer would be asked to
 * condense a region it cannot shrink. The ceiling is 95%, leaving room for the
 * output reservation — a 100% trigger can never fire before the window overflows.
 */
function clampRatio(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(0.95, Math.max(0.1, n));
}

/**
 * Clamp the retained-tail ratio.
 *
 * Kept well under the trigger ratio: `validateRatioRetention` rejects a plugin
 * whose retain ratio reaches its threshold, because the retained tail would then
 * cover the whole compactable region and every compaction would find nothing it
 * is allowed to replace.
 */
function clampRetain(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(0.5, Math.max(0.02, n));
}

function text(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

/**
 * Normalize a raw settings value into the full shape.
 *
 * `ingress` used to be the ledger plugin's only switch and it wrote a legacy
 * `enabled` key of its own; the merged schema owns `enabled` for the saviour
 * policy, so a stored ledger-era `enabled` cannot be told apart from a saviour
 * one. The migration in `index.js` moves the old entries into this namespace
 * before the first read, and this normalizer treats an absent `ingress` as on.
 */
export function settingsSchema(value) {
  const source = value && typeof value === "object" ? value : {};
  return {
    enabled: bool(source.enabled, DEFAULTS.enabled),
    mode: MODES.includes(source.mode) ? source.mode : DEFAULTS.mode,
    provider: text(source.provider),
    model: text(source.model),
    reasoningEffort: text(source.reasoningEffort),
    fallbackProvider: text(source.fallbackProvider),
    fallbackModel: text(source.fallbackModel),
    fallbackReasoningEffort: text(source.fallbackReasoningEffort),
    rescueAfterFailures: intInRange(source.rescueAfterFailures, 1, 5, DEFAULTS.rescueAfterFailures),
    officialExtraPrompt: text(source.officialExtraPrompt).slice(0, MAX_EXTRA_PROMPT),
    rescueExtraPrompt: text(source.rescueExtraPrompt).slice(0, MAX_EXTRA_PROMPT),
    thresholdOverride: bool(source.thresholdOverride, DEFAULTS.thresholdOverride),
    thresholdRatio: clampRatio(source.thresholdRatio, DEFAULTS.thresholdRatio),
    headroomTokens: intInRange(source.headroomTokens, 0, 400000, DEFAULTS.headroomTokens),
    retainRatio: clampRetain(source.retainRatio, DEFAULTS.retainRatio),
    ingress: bool(source.ingress, DEFAULTS.ingress),
    snapImages: bool(source.snapImages, DEFAULTS.snapImages),
    imagePixelBudget: intInRange(source.imagePixelBudget, 200000, 4000000, DEFAULTS.imagePixelBudget),
    minSnapTokens: intInRange(source.minSnapTokens, 200, 200000, DEFAULTS.minSnapTokens),
    savingsRatio: ratio(source.savingsRatio, DEFAULTS.savingsRatio),
    confirmFold: bool(source.confirmFold, DEFAULTS.confirmFold),
    replaceDefault: bool(source.replaceDefault, DEFAULTS.replaceDefault),
    engine: ENGINES.includes(source.engine) ? source.engine : DEFAULTS.engine
  };
}

/** Field table shared by the schema and its canonical wire envelope. */
export const FIELDS = {
  enabled: { type: "boolean", meta: { default: DEFAULTS.enabled } },
  mode: { type: "string", meta: { default: DEFAULTS.mode } },
  provider: { type: "string", meta: { default: DEFAULTS.provider } },
  model: { type: "string", meta: { default: DEFAULTS.model } },
  reasoningEffort: { type: "string", meta: { default: DEFAULTS.reasoningEffort } },
  fallbackProvider: { type: "string", meta: { default: DEFAULTS.fallbackProvider } },
  fallbackModel: { type: "string", meta: { default: DEFAULTS.fallbackModel } },
  fallbackReasoningEffort: { type: "string", meta: { default: DEFAULTS.fallbackReasoningEffort } },
  rescueAfterFailures: { type: "number", meta: { step: 1, min: 1, max: 5, default: DEFAULTS.rescueAfterFailures } },
  officialExtraPrompt: { type: "string", meta: { default: DEFAULTS.officialExtraPrompt } },
  rescueExtraPrompt: { type: "string", meta: { default: DEFAULTS.rescueExtraPrompt } },
  thresholdOverride: { type: "boolean", meta: { default: DEFAULTS.thresholdOverride } },
  thresholdRatio: { type: "number", meta: { min: 0.1, max: 0.95, default: DEFAULTS.thresholdRatio } },
  headroomTokens: { type: "number", meta: { step: 1024, min: 0, max: 400000, default: DEFAULTS.headroomTokens } },
  retainRatio: { type: "number", meta: { min: 0.02, max: 0.5, default: DEFAULTS.retainRatio } },
  ingress: { type: "boolean", meta: { default: DEFAULTS.ingress } },
  snapImages: { type: "boolean", meta: { default: DEFAULTS.snapImages } },
  imagePixelBudget: { type: "number", meta: { step: 1000, min: 200000, max: 4000000, default: DEFAULTS.imagePixelBudget } },
  minSnapTokens: { type: "number", meta: { step: 1, min: 200, max: 200000, default: DEFAULTS.minSnapTokens } },
  savingsRatio: { type: "number", meta: { min: 0.05, max: 1, default: DEFAULTS.savingsRatio } },
  confirmFold: { type: "boolean", meta: { default: DEFAULTS.confirmFold } },
  replaceDefault: { type: "boolean", meta: { default: DEFAULTS.replaceDefault } },
  engine: { type: "string", meta: { default: DEFAULTS.engine } }
};

/**
 * Canonical `{ uid, refs }` envelope. The browser settings form reads the
 * Host-projected schema through `configForms`, but the diagnostics pane and the
 * tests compare against this envelope, so it stays published.
 */
settingsSchema.toJSON = () => buildObjectEnvelope(FIELDS);

/**
 * The live Config schema.
 *
 * Every field is `.volatile()` because that is the only kind the settings form
 * writes back, and the page edits all of them. `settings.register(ns,
 * schema)` no longer exists on this harness line; the resolved Config instance
 * arrives as `apply(ctx, config)` and `settings.update(ns, patch)` persists.
 */
export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled).volatile()
    .description("Enable automatic model rescue after repeated failures of the built-in summarizer."),
  mode: z.union(MODES).default(DEFAULTS.mode).volatile()
    .description("Use the built-in summarizer first (rescue) or send compaction directly to the configured model (direct)."),
  provider: z.string().default(DEFAULTS.provider).volatile()
    .description("Provider for the primary compaction model."),
  model: z.string().default(DEFAULTS.model).volatile()
    .description("Primary compaction model."),
  reasoningEffort: z.string().default(DEFAULTS.reasoningEffort).volatile()
    .description("Reasoning level of the primary compaction model."),
  fallbackProvider: z.string().default(DEFAULTS.fallbackProvider).volatile()
    .description("Provider for the optional backup model. Leave blank to disable the backup."),
  fallbackModel: z.string().default(DEFAULTS.fallbackModel).volatile()
    .description("Optional model used if the primary compaction model fails."),
  fallbackReasoningEffort: z.string().default(DEFAULTS.fallbackReasoningEffort).volatile()
    .description("Reasoning level of the backup model."),
  rescueAfterFailures: z.number().min(1).max(5).step(1)
    .default(DEFAULTS.rescueAfterFailures).volatile()
    .description("Consecutive built-in summarizer failures before the configured model takes over in rescue mode."),
  officialExtraPrompt: z.string().default(DEFAULTS.officialExtraPrompt).volatile()
    .description("Supplementary requirements added on top of the read-only built-in compaction prompt."),
  rescueExtraPrompt: z.string().default(DEFAULTS.rescueExtraPrompt).volatile()
    .description("Supplementary requirements added on top of the read-only rescue compaction prompt."),
  thresholdOverride: z.boolean().default(DEFAULTS.thresholdOverride).volatile()
    .description("Override the automatic compaction threshold. Turn off to use the compaction-basic settings."),
  thresholdRatio: z.number().min(0.1).max(0.95).step(0.01)
    .default(DEFAULTS.thresholdRatio).volatile()
    .description("Fraction of the context window that triggers compaction unless headroom requires it sooner."),
  headroomTokens: z.number().min(0).max(400000).step(1024)
    .default(DEFAULTS.headroomTokens).volatile()
    .description("Absolute number of tokens to leave free in the context window."),
  retainRatio: z.number().min(0.02).max(0.5).step(0.01)
    .default(DEFAULTS.retainRatio).volatile()
    .description("Fraction of the message budget to retain verbatim. Keep it below the trigger ratio."),
  ingress: z.boolean().default(DEFAULTS.ingress).volatile()
    .description("Trim large, unsent tool results from the immediately preceding step of the current turn."),
  snapImages: z.boolean().default(DEFAULTS.snapImages).volatile()
    .description("Allow dense PNG excerpts for models that accept images."),
  imagePixelBudget: z.number().min(200000).max(4000000).step(1000)
    .default(DEFAULTS.imagePixelBudget).volatile()
    .description("Image pixel budget. Match the llm-deepseek imagePixelBudget setting."),
  minSnapTokens: z.number().min(200).max(200000).step(1)
    .default(DEFAULTS.minSnapTokens).volatile()
    .description("Minimum estimated token count before a tool result is excerpted or rendered as an image."),
  savingsRatio: z.number().min(0.05).max(1).step(0.01)
    .default(DEFAULTS.savingsRatio).volatile()
    .description("Use PNG only if the excerpt plus image fits within this fraction of the original token count."),
  confirmFold: z.boolean().default(DEFAULTS.confirmFold).volatile()
    .description("Require a second click before a manual mechanical fold."),
  replaceDefault: z.boolean().default(DEFAULTS.replaceDefault).volatile()
    .description("Use local folding for /compact, automatic compaction, and overflow recovery."),
  engine: z.string().default(DEFAULTS.engine).volatile()
    .description("Default /compact-manager engine: auto chooses by availability, ledger folds locally, and saviour uses the model path.")
});
