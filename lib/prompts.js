/**
 * Read-only base prompts and the user's supplementary prompt.
 *
 * Two model paths exist and their base prompts cannot be edited from the
 * settings page:
 *
 * - The built-in path uses DSH's own compaction-basic COMPACTION_INSTRUCTION.
 *   It is appended by DSH after the replayed conversation prefix, so the plugin
 *   can only add a trailing user message in front of it (see
 *   `appendExtraToSummarizationInput` in compact-core.js).
 * - The rescue path uses the plugin's own SUMMARY_PROMPT as the system prompt,
 *   so the supplementary text is appended to that system prompt directly.
 *
 * Either way the user's text is framed as an addition on top of the base
 * requirements, never as a replacement. The lead-in follows where the text
 * lands: the rescue path appends after the base prompt ("above"), while the
 * built-in path can only place it before DSH's instruction ("below").
 *
 * The built-in instruction is a constant inside DSH and is not exported, so the
 * plugin reads it out of the installed DSH package once at startup
 * (`syncOfficialPromptSnapshot`). The bundled copy below is only the fallback
 * used when that read fails (for example in tests or an unusual packaging).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Upper bound for the supplementary prompt, in characters. */
export const MAX_EXTRA_PROMPT = 4000;

/** Lead-in when the supplementary prompt follows the base prompt (rescue path). */
export const EXTRA_PROMPT_LEAD = "在以上要求基础上，额外要求：\n";

/** Lead-in when the supplementary prompt precedes the base instruction (built-in path). */
export const EXTRA_PROMPT_LEAD_BEFORE = "在以下要求基础上，额外要求：\n";

/**
 * Fallback copy of DSH 0.4 compaction-basic COMPACTION_INSTRUCTION, used only
 * when the startup sync cannot read the installed DSH package.
 */
export const OFFICIAL_PROMPT = [
  "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.",
  "",
  "Include:",
  "- Current progress and key decisions made",
  "- Important context, constraints, or user preferences",
  "- What remains to be done (clear next steps)",
  "- Any critical data, examples, or references needed to continue",
  "",
  "Be concise, structured, and focused on helping the next LLM seamlessly continue the work.",
  "",
  "- Output only the checkpoint text: do not call any tool.",
  "- If the conversation contains an earlier <compacted-summary> block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.",
  ""
].join("\n");

/** Trim a user-supplied extra prompt and cap it at the documented bound. */
export function normalizeExtraPrompt(value) {
  return typeof value === "string" ? value.slice(0, MAX_EXTRA_PROMPT).trim() : "";
}

/** Append the user's extra requirements after a base prompt. */
export function withExtraPrompt(base, extraPrompt) {
  const extra = normalizeExtraPrompt(extraPrompt);
  return extra ? `${base}\n\n${EXTRA_PROMPT_LEAD}${extra}` : base;
}

/** The standalone user message that carries the extra requirements in the built-in path. */
export function extraPromptMessage(extraPrompt) {
  const extra = normalizeExtraPrompt(extraPrompt);
  if (!extra) return undefined;
  return { role: "user", content: [{ type: "text", text: EXTRA_PROMPT_LEAD_BEFORE + extra }] };
}

// ---------------------------------------------------------------------------
// Startup snapshot of the built-in instruction
// ---------------------------------------------------------------------------

let syncedOfficialPrompt;

/** The built-in instruction to show read-only: synced snapshot first, bundled copy as fallback. */
export function currentOfficialPrompt() {
  return typeof syncedOfficialPrompt === "string" && syncedOfficialPrompt.trim()
    ? syncedOfficialPrompt
    : OFFICIAL_PROMPT;
}

/** Forget a synced snapshot (tests; the next sync repopulates it). */
export function resetOfficialPromptSnapshot() {
  syncedOfficialPrompt = undefined;
}

function skipQuoted(source, start) {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") { i += 2; continue; }
    if (quote === "`" && ch === "$" && source[i + 1] === "{") {
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        const c = source[i];
        if (c === '"' || c === "'" || c === "`") { i = skipQuoted(source, i); continue; }
        if (c === "{") depth += 1;
        else if (c === "}") depth -= 1;
        i += 1;
      }
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return source.length;
}

function matchingBracket(source, open) {
  let depth = 0;
  let i = open;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === "`") { i = skipQuoted(source, i); continue; }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function stringConst(source, name) {
  const pattern = new RegExp(`const\\s+${name}\\s*=\\s*("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*')`);
  const match = pattern.exec(source);
  if (!match) return undefined;
  try {
    const value = new Function(`"use strict"; return ${match[1]};`)();
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pull the joined COMPACTION_INSTRUCTION text out of DSH's compaction-basic
 * source. The array literal is evaluated only with the tag constants declared in
 * that same file; any parse failure returns undefined so the caller can fall back.
 */
export function extractCompactionInstruction(source) {
  if (typeof source !== "string") return undefined;
  const marker = source.indexOf("const COMPACTION_INSTRUCTION = [");
  if (marker === -1) return undefined;
  const open = source.indexOf("[", marker);
  const close = matchingBracket(source, open);
  if (open === -1 || close === -1) return undefined;
  const arrayExpr = source.slice(open, close + 1);
  const tags = {
    SUMMARY_OPEN_TAG: stringConst(source, "SUMMARY_OPEN_TAG") ?? "<compacted-summary>",
    SUMMARY_CLOSE_TAG: stringConst(source, "SUMMARY_CLOSE_TAG") ?? "</compacted-summary>",
    RECENT_OPEN_TAG: stringConst(source, "RECENT_OPEN_TAG") ?? "<recent-messages>",
    RECENT_CLOSE_TAG: stringConst(source, "RECENT_CLOSE_TAG") ?? "</recent-messages>"
  };
  let items;
  try {
    items = new Function(
      "SUMMARY_OPEN_TAG", "SUMMARY_CLOSE_TAG", "RECENT_OPEN_TAG", "RECENT_CLOSE_TAG",
      `"use strict"; return (${arrayExpr});`
    )(tags.SUMMARY_OPEN_TAG, tags.SUMMARY_CLOSE_TAG, tags.RECENT_OPEN_TAG, tags.RECENT_CLOSE_TAG);
  } catch {
    return undefined;
  }
  if (!Array.isArray(items) || !items.length || !items.every((item) => typeof item === "string")) return undefined;
  const joinMatch = /^\s*\.join\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/.exec(source.slice(close + 1));
  let separator = "\n";
  if (joinMatch) {
    try {
      const parsed = new Function(`"use strict"; return ${joinMatch[1]};`)();
      if (typeof parsed === "string") separator = parsed;
    } catch {}
  }
  const text = items.join(separator);
  return text.trim().length > 0 ? text : undefined;
}

/** Candidate DSH roots for the running host: packaged app.asar, unpacked app, cwd. */
export function dshRootCandidates() {
  const roots = new Set();
  const add = (value) => { if (typeof value === "string" && value) roots.add(value); };
  for (const arg of process.argv) {
    const text = String(arg);
    const packed = /^(.*?app\.asar)[\\/]dsh(?:[\\/]|$)/.exec(text);
    if (packed) add(join(packed[1], "dsh"));
    const nested = /^(.*?)[\\/]dsh[\\/]node_modules[\\/]@deepseek-ai[\\/]/.exec(text);
    if (nested) add(join(nested[1], "dsh"));
  }
  if (process.resourcesPath) {
    add(join(process.resourcesPath, "app.asar", "dsh"));
    add(join(process.resourcesPath, "app", "dsh"));
  }
  if (process.execPath) {
    const base = dirname(process.execPath);
    add(join(base, "resources", "app.asar", "dsh"));
    add(join(base, "resources", "app", "dsh"));
  }
  add(process.cwd());
  return [...roots];
}

const COMPACTION_BASIC_FILES = [
  join("node_modules", "@deepseek-ai", "dsh-compaction-basic", "lib", "index.js"),
  join("node_modules", "@deepseek-ai", "dsh-compaction-basic", "src", "summarizer.ts")
];

/**
 * Read the installed DSH compaction instruction once at plugin startup.
 * `options.roots` / `options.readFile` are test seams; production uses the
 * running process and fs.
 */
export function syncOfficialPromptSnapshot(options = {}) {
  const roots = options.roots ?? dshRootCandidates();
  const readFile = options.readFile ?? readFileSync;
  for (const root of roots) {
    for (const relative of COMPACTION_BASIC_FILES) {
      try {
        const file = join(root, relative);
        const text = extractCompactionInstruction(readFile(file, "utf8"));
        if (text !== undefined) {
          syncedOfficialPrompt = text;
          return { synced: true, source: file };
        }
      } catch {
        // Try the next candidate; a missing file is expected on non-DSH hosts.
      }
    }
  }
  syncedOfficialPrompt = undefined;
  return { synced: false };
}
