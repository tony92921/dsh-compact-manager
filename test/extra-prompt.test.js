/**
 * Tests for the supplementary prompt.
 *
 * Two model paths exist and both must carry the user's extra requirements:
 *
 * - The rescue path appends them after the plugin's own SUMMARY_PROMPT.
 * - The built-in path can only add a trailing user message in front of DSH's
 *   fixed COMPACTION_INSTRUCTION (DSH appends that instruction itself), and the
 *   plugin wraps the engine's `summarize` so both the manual and the automatic
 *   built-in path go through that wrapper.
 *
 * The replayed conversation prefix must stay byte-identical so the provider's
 * KV-cache prefix is still reusable.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { Controller } from "../lib/controller.js";
import { appendExtraToSummarizationInput, compress, SUMMARY_PROMPT } from "../lib/compact-core.js";
import { settingsSchema } from "../lib/config.js";
import {
  EXTRA_PROMPT_LEAD,
  EXTRA_PROMPT_LEAD_BEFORE,
  MAX_EXTRA_PROMPT,
  OFFICIAL_PROMPT,
  currentOfficialPrompt,
  extractCompactionInstruction,
  extraPromptMessage,
  normalizeExtraPrompt,
  resetOfficialPromptSnapshot,
  syncOfficialPromptSnapshot,
  withExtraPrompt
} from "../lib/prompts.js";

test("supplementary prompt is appended after the base prompt with the requested framing", () => {
  assert.equal(withExtraPrompt(SUMMARY_PROMPT, ""), SUMMARY_PROMPT);
  assert.equal(withExtraPrompt(SUMMARY_PROMPT, "   "), SUMMARY_PROMPT);
  const combined = withExtraPrompt(SUMMARY_PROMPT, "  用中文写 checkpoint  ");
  assert.equal(combined, `${SUMMARY_PROMPT}\n\n${EXTRA_PROMPT_LEAD}用中文写 checkpoint`);
  assert.ok(combined.startsWith(SUMMARY_PROMPT), "the read-only base prompt must stay unchanged");
  assert.equal(EXTRA_PROMPT_LEAD, "在以上要求基础上，额外要求：\n");
  assert.equal(EXTRA_PROMPT_LEAD_BEFORE, "在以下要求基础上，额外要求：\n");
});

test("the read-only official prompt mirrors DSH 0.4 compaction-basic", () => {
  assert.match(OFFICIAL_PROMPT, /CONTEXT CHECKPOINT COMPACTION/);
  assert.match(OFFICIAL_PROMPT, /<compacted-summary>/);
  assert.match(OFFICIAL_PROMPT, /Output only the checkpoint text: do not call any tool\./);
});

const SAMPLE_SOURCE = [
  "const SUMMARY_OPEN_TAG = \"<compacted-summary>\";",
  "const COMPACTION_INSTRUCTION = [",
  "  \"Line one\",",
  "  \"\",",
  "  `- Earlier ${SUMMARY_OPEN_TAG} block`",
  "].join(\"\\n\");"
].join("\n");

test("the built-in prompt is extracted from DSH's compaction-basic source", () => {
  assert.equal(extractCompactionInstruction(SAMPLE_SOURCE), "Line one\n\n- Earlier <compacted-summary> block");
  assert.equal(extractCompactionInstruction("no prompt here"), undefined);
  assert.equal(extractCompactionInstruction("const COMPACTION_INSTRUCTION = [broken"), undefined);
});

test("startup sync reads the installed DSH prompt once and falls back when unavailable", () => {
  resetOfficialPromptSnapshot();
  assert.equal(currentOfficialPrompt(), OFFICIAL_PROMPT, "without a sync the bundled snapshot is shown");
  const seen = [];
  const result = syncOfficialPromptSnapshot({
    roots: ["C:/dsh"],
    readFile: (file) => {
      seen.push(file.replace(/\\/g, "/"));
      return SAMPLE_SOURCE;
    }
  });
  assert.equal(result.synced, true);
  assert.ok(seen[0].endsWith("node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js"));
  assert.equal(currentOfficialPrompt(), "Line one\n\n- Earlier <compacted-summary> block");

  resetOfficialPromptSnapshot();
  assert.equal(currentOfficialPrompt(), OFFICIAL_PROMPT);
  const failed = syncOfficialPromptSnapshot({
    roots: ["C:/missing"],
    readFile: () => { throw new Error("ENOENT"); }
  });
  assert.equal(failed.synced, false);
  assert.equal(currentOfficialPrompt(), OFFICIAL_PROMPT, "a failed sync keeps the fallback copy");
});

test("extra prompt is trimmed and capped by the normalizer and the config schema", () => {
  assert.equal(normalizeExtraPrompt(undefined), "");
  assert.equal(normalizeExtraPrompt("x".repeat(MAX_EXTRA_PROMPT + 50)).length, MAX_EXTRA_PROMPT);
  const defaults = settingsSchema({});
  assert.equal(defaults.officialExtraPrompt, "");
  assert.equal(defaults.rescueExtraPrompt, "");
  const capped = settingsSchema({
    officialExtraPrompt: "y".repeat(MAX_EXTRA_PROMPT + 50),
    rescueExtraPrompt: "z".repeat(MAX_EXTRA_PROMPT + 50)
  });
  assert.equal(capped.officialExtraPrompt.length, MAX_EXTRA_PROMPT);
  assert.equal(capped.rescueExtraPrompt.length, MAX_EXTRA_PROMPT);
  assert.equal(settingsSchema({ officialExtraPrompt: 42, rescueExtraPrompt: 42 }).officialExtraPrompt, "");
  assert.equal(settingsSchema({ officialExtraPrompt: 42, rescueExtraPrompt: 42 }).rescueExtraPrompt, "");
  assert.deepEqual(extraPromptMessage("  "), undefined);
  assert.equal(extraPromptMessage("补充")?.content?.[0]?.text, `${EXTRA_PROMPT_LEAD_BEFORE}补充`,
    "the built-in path places the extra text before DSH's instruction, so it says below");
});

test("official summarization input gains a trailing user message without touching the prefix", () => {
  const input = {
    tools: [{ name: "read" }],
    messages: [
      { role: "system", content: [{ type: "text", text: "system" }] },
      { role: "user", content: [{ type: "text", text: "history" }] }
    ],
    inputTokens: 100
  };
  const before = JSON.stringify(input);
  const next = appendExtraToSummarizationInput(input, "保留报错原文");
  assert.equal(JSON.stringify(input), before, "the caller's input must not be mutated");
  assert.equal(next.messages.length, 3);
  assert.equal(next.messages[0], input.messages[0]);
  assert.equal(next.messages[1], input.messages[1]);
  assert.equal(next.messages[2].role, "user");
  assert.equal(next.messages[2].content[0].text, `${EXTRA_PROMPT_LEAD_BEFORE}保留报错原文`);
  assert.ok(next.inputTokens > input.inputTokens, "the extra text must be priced into the output cap");
  assert.equal(next.tools, input.tools);
  assert.equal(appendExtraToSummarizationInput(input, "   "), input, "blank extra text changes nothing");
});

test("rescue compress sends the extra requirement after SUMMARY_PROMPT", async () => {
  const calls = [];
  const llm = {
    resolveModelInfo: async (provider, model) => ({
      provider, id: model, context: { contextWindow: 128000 }, defaultMaxTokens: 8192
    }),
    stream(request) {
      calls.push(request);
      return (async function* () {
        yield { type: "text-delta", index: 0, text: "短摘要" };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    }
  };
  const input = { messages: [{ role: "user", content: [{ type: "text", text: "很长的历史内容 ".repeat(400) }] }] };
  const result = await compress({ llm }, input, { session: { id: "s1" } }, {
    target: { provider: "p", model: "m" },
    locale: "zh",
    signal: new AbortController().signal,
    progress: () => {},
    extraPrompt: "用中文输出"
  });
  assert.ok(result);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].system, `${SUMMARY_PROMPT}\n\n${EXTRA_PROMPT_LEAD}用中文输出`);
  assert.equal(calls[0].purpose, "compaction");
  assert.equal(calls[0].messages[0].content[0].text.includes("用中文输出"), false,
    "the extra requirement rides on the system prompt, not the transcript wrapper");

  await compress({ llm }, input, { session: { id: "s1" } }, {
    target: { provider: "p", model: "m" },
    locale: "zh",
    signal: new AbortController().signal,
    progress: () => {}
  });
  assert.equal(calls[1].system, SUMMARY_PROMPT, "an empty extra prompt leaves the base prompt untouched");
});

test("the engine summarize wrapper carries the extra prompt into DSH's built-in path", async () => {
  const captured = [];
  const engine = {
    compactRegion: async () => null,
    compactIfNeeded: async () => null,
    compactNow: async () => null,
    summarize: async (input) => {
      captured.push(input);
      return { summary: [{ type: "text", text: "ok" }] };
    }
  };
  const fiber = {
    uid: 1,
    entry: { options: { name: "@deepseek-ai/dsh-compaction-basic" } },
    ctx: { get: (name) => name === "compaction" ? engine : undefined }
  };
  let settings = settingsSchema({ officialExtraPrompt: "保留报错原文" });
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect: (fn) => { const dispose = fn(); return typeof dispose === "function" ? dispose : () => {}; },
    on: () => () => {},
    get: () => undefined,
    registry: { values: () => [{ fibers: [fiber] }] },
    llm: { resolveModelInfo: async (provider, model) => ({ provider, id: model, context: { contextWindow: 128000 } }) },
    sessionProjections: { stateOf: () => undefined },
    agents: { get: () => undefined },
    tokenMeter: { measure: () => ({ totalTokens: 0, surfaceTokens: 0, nodes: [] }), estimateMessage: () => 0 },
    waterfall: (_n, _p, fallback) => fallback()
  };
  const controller = new Controller(ctx, { get: () => settings }, undefined);
  const input = {
    messages: [
      { role: "system", content: [{ type: "text", text: "system" }] },
      { role: "user", content: [{ type: "text", text: "history" }] }
    ],
    inputTokens: 50
  };
  await engine.summarize(input, { session: { id: "s1" } }, new AbortController().signal);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].messages.length, 3);
  assert.equal(captured[0].messages[0], input.messages[0], "the system prefix stays byte-identical");
  assert.equal(captured[0].messages[1], input.messages[1], "the history prefix stays byte-identical");
  assert.equal(captured[0].messages[2].content[0].text, `${EXTRA_PROMPT_LEAD_BEFORE}保留报错原文`);
  assert.ok(captured[0].inputTokens > input.inputTokens);
  assert.equal(input.messages.length, 2, "the caller's input must not be mutated");

  // With no supplementary prompt the wrapper must send nothing extra at all:
  // no trailing message and no lead-in sentence.
  settings = settingsSchema({});
  await engine.summarize(input, { session: { id: "s1" } }, new AbortController().signal);
  assert.equal(captured[1], input, "an empty extra prompt must not add any message");

  // Restoring the binding must put the original engine method back.
  for (const binding of controller.bindings.values()) binding.restore();
  await engine.summarize(input, { session: { id: "s1" } }, new AbortController().signal);
  assert.equal(captured[2], input, "after restore, no extra prompt is injected");
});
