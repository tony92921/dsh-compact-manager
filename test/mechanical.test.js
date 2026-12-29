/**
 * Tests for the mechanical compaction path.
 *
 * The unit tests in `ledger.test.js` cover the fold card and the ingress shaper,
 * and `config.test.js` covers the decision table. What none of them exercise is
 * what the plugin actually builds: a mechanical fold that runs as a real
 * `compactSurfaceRegion` transaction, sharing its marker triple and stability
 * checks with the model path.
 *
 * That needs a session stand-in with a real surface, a token meter that prices
 * nodes, and an agent that can run maintenance. The fakes below are deliberately
 * small but not lenient: they reject a malformed surface op and they do not let a
 * compaction marker pair stay open, because those are the two ways a wrong
 * implementation would corrupt a log instead of failing loudly.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { Controller } from "../lib/controller.js";
import { compactSurfaceRegion } from "../lib/compact-core.js";
import { hookStats, noteFold, noteModel, noteModelFailure, noteModelTarget, resetFoldStats } from "../lib/ledger/hook.js";
import { DEFAULTS, settingsSchema } from "../lib/config.js";

/** A session with a surface, an append log, and the accessors the region code uses. */
function makeSession(messages) {
  const log = [];
  const nodes = [];
  let openTurn = null;
  let generation = 0;

  const session = {
    seq: 0,
    get surface() {
      return {
        nodes: [...nodes],
        get replaceGeneration() {
          return generation;
        }
      };
    },
    eventAt: (seq) => log.find((event) => event.seq === seq),
    snapshotEvents: (from) => log.filter((event) => event.seq >= from),
    requestHeader: () => ({
      config: { provider: "p", model: "m", maxTokens: 8192 },
      tools: [{ name: "read", description: "read a file" }]
    }),
    deriveEventMessage: (event) => event?.data?.message ?? null,
    append(type, data, options = {}) {
      const op = options.surfaceOp;
      if (op && typeof op === "object" && !("startSeq" in op)) {
        throw new Error(`session event "${type}" carries an invalid replace surfaceOp`);
      }
      const event = { seq: log.length, type, data, ...options };
      log.push(event);
      session.seq = log.length;
      if (type === "compaction/start") openTurn = data;
      if (type === "compaction/end") openTurn = null;
      if (op && typeof op === "object") {
        // Replacement: the card takes the place of every shadowed node.
        const at = nodes.indexOf(op.startSeq);
        const remove = nodes.findIndex((seq) => seq === op.endSeq) - at + 1;
        nodes.splice(at, remove, event.seq);
        generation += 1;
      } else if (!type.startsWith("compaction/")) {
        // Compaction markers are lifecycle records, not surface nodes; appending
        // them to the surface would make every fold look like it grew history.
        nodes.push(event.seq);
      }
      return event;
    },
    get openTurn() {
      return openTurn;
    },
    get log() {
      return log;
    }
  };

  for (const [index, message] of messages.entries()) {
    const event = { seq: index, type: index === 0 ? "system/message" : "user/message", data: { message } };
    log.push(event);
    nodes.push(index);
  }
  session.seq = log.length;
  return session;
}

/** Price each surface node by its text length; enough for range selection. */
function makeMeter() {
  return {
    measure(session) {
      const nodes = session.surface.nodes.map((seq) => {
        const text = JSON.stringify(session.eventAt(seq)?.data?.message ?? "");
        const tokens = Math.ceil(text.length / 4);
        return { seq, tokens, heuristicTokens: tokens };
      });
      const surfaceTokens = nodes.reduce((sum, node) => sum + node.tokens, 0);
      return { nodes, surfaceTokens, totalTokens: surfaceTokens, baseline: { kind: "usage", tokens: surfaceTokens } };
    },
    estimateMessage: (message) => Math.ceil(JSON.stringify(message ?? "").length / 4)
  };
}

/** A user message big enough that the fold is strictly smaller than its input. */
function bigMessage(index) {
  const body = Array.from({ length: 40 }, (_, line) => `line ${line} of turn ${index} ` + "x".repeat(60)).join("\n");
  return { role: "user", content: [{ type: "text", text: `Goal ${index}\n${body}` }], source: { kind: "user" } };
}

function makeAgent(session, meter) {
  const agent = {
    session,
    options: { provider: "p", model: "m" },
    status: "idle",
    async runMaintenance(run) {
      return run(new AbortController().signal);
    }
  };
  return agent;
}

/**
 * Context slice sufficient for one engine binding plus the region dependencies.
 *
 * The engine fiber's own scope is what `binding.ctx` refers to, so it has to
 * expose the same services the root does — that is how the real preset isolate
 * behaves, and a root-only stub would hide a genuine scoping bug.
 */
function makeContext(session, meter, engine) {
  const effects = [];
  const services = {
    tokenMeter: meter,
    llm: { resolveModelInfo: (provider, model) => Promise.resolve({ provider, id: model, context: { contextWindow: 128000 }, defaultMaxTokens: 8192 }) },
    sessions: { flush: async () => {} }
  };
  const scoped = {
    tokenMeter: services.tokenMeter,
    llm: services.llm,
    sessions: services.sessions,
    waterfall: (_name, payload, fallback) => fallback(),
    get: (name) => services[name]
  };
  const fiber = { uid: 1, entry: { options: { name: "@deepseek-ai/dsh-compaction-basic" } }, ctx: { ...scoped, get: () => engine } };
  return {
    registry: { values: () => [{ fibers: [fiber] }] },
    tokenMeter: meter,
    llm: services.llm,
    sessionProjections: { stateOf: () => undefined },
    sessions: services.sessions,
    waterfall: (_name, payload, fallback) => fallback(),
    on: () => () => {},
    effect(fn) {
      effects.push(fn);
      const dispose = fn();
      return () => (typeof dispose === "function" ? dispose() : undefined);
    },
    effects
  };
}

function makeController(settingsOverride = {}) {
  const messages = [bigMessage(1), bigMessage(2), bigMessage(3), bigMessage(4)];
  const session = makeSession(messages);
  const meter = makeMeter();
  const engine = { compactRegion: async () => null, compactIfNeeded: async () => null, compactNow: async () => null };
  const ctx = makeContext(session, meter, engine);
  const config = { ...DEFAULTS, ...settingsOverride };
  const live = settingsSchema(config);
  const controller = new Controller(ctx, { get: () => live }, undefined);
  const agent = makeAgent(session, meter);
  return { controller, agent, session, meter, engine, config: live };
}

/**
 * A controller whose context can resolve the agent by session id.
 *
 * `requestAndWait` is the seam the commands use: it has to look the agent up
 * from an id, queue through `request()`, and then report the outcome of *that*
 * run. The plain fixture has no agent registry, so this adds the one lookup and
 * nothing else.
 */
function makeRequestable(settingsOverride = {}) {
  const base = makeController(settingsOverride);
  const agents = [base.agent];
  base.agent.session.id ??= "s1";
  base.controller.ctx.agents = {
    get: (id) => agents.find((agent) => agent.session.id === id),
    list: () => agents
  };
  return { ...base, agents };
}

test("a command run reports the outcome of the fold it queued", async () => {
  // `/compact ledger` and the second button must reach the same code: the
  // command path is `requestAndWait` -> `request` -> `runIdle` -> `runPending`
  // -> `mechanical`, so a passing result here proves the command really ran the
  // button's fold rather than a parallel copy of it.
  resetFoldStats();
  const { controller, agent, session } = makeRequestable();
  const outcome = await controller.requestAndWait(agent.session.id, "mechanical", undefined, "cmd-1");
  assert.equal(outcome.queued, undefined, "an idle agent must run immediately, not queue");
  assert.ok(outcome.result, "the fold must produce a result");
  assert.equal(session.log.filter((event) => event.type === "compaction/start").length, 1);
  assert.ok(session.log.some((event) => event.type === "compaction/summary"));
});

test("a command queued behind a busy agent reports queued, not a result", async () => {
  // Claiming success here would describe a compaction that has not run yet: the
  // work starts at the next step boundary, which is the point of sharing the
  // button's queue instead of owning the maintenance window.
  const { controller, agent } = makeRequestable();
  agent.status = "running";
  const outcome = await controller.requestAndWait(agent.session.id, "mechanical", undefined, "cmd-2");
  assert.equal(outcome.queued, true);
  assert.equal(outcome.result, undefined, "nothing has run yet");
});

test("an engine argument overrides the setting for that run only", async () => {
  // `/compact ledger` must fold even with `engine: saviour` configured, and the
  // setting must survive so the next click still follows the pane.
  const { controller, agent } = makeRequestable({ engine: "saviour", provider: "p", model: "m" });
  const before = controller.settings.get().engine;
  await controller.requestAndWait(agent.session.id, "mechanical", "ledger", "cmd-3");
  assert.equal(controller.settings.get().engine, before, "the override must not be persisted");
  assert.equal(controller.chooseFor(controller.settings.get(), "ledger"), "ledger");
});

test("the mechanical fold writes the same marker triple as the model path", async () => {
  resetFoldStats();
  const { controller, agent, session } = makeController();

  const result = await controller.mechanical(agent, new AbortController().signal, undefined, { owner: null });

  assert.ok(result, "fold must produce a result");
  const types = session.log.map((event) => event.type);

  // start -> summary -> end, in that order, then the replacement body. Anything
  // else would not be readable by the history UI or undo.
  const start = types.indexOf("compaction/start");
  const summary = types.indexOf("compaction/summary");
  const end = types.indexOf("compaction/end");
  assert.ok(start !== -1, "compaction/start must be appended");
  assert.ok(summary > start, "summary must follow start");
  assert.ok(end > summary, "end must follow summary");
  assert.equal(types.filter((type) => type === "compaction/start").length, 1);
  assert.equal(types.filter((type) => type === "compaction/end").length, 1);

  const summaryEvent = session.log[summary];
  assert.equal(summaryEvent.data.provider, "dsh-compact-manager");
  assert.equal(summaryEvent.data.model, "local-ledger");
  const cardText = summaryEvent.data.summary[0].text;
  assert.ok(cardText.includes("[Snapcompact]"), "the card headline must identify the fold");
  assert.ok(cardText.includes("FILES") || cardText.includes("INTENTS") || cardText.includes("EXCERPT"),
    "the card must carry at least one section");

  // The replacement is recorded as a real surface op with the seq pair.
  const replace = session.log.find((event) => event.surfaceOp && typeof event.surfaceOp === "object");
  assert.ok(replace, "a replace surface op must be appended");
  assert.ok("startSeq" in replace.surfaceOp && "endSeq" in replace.surfaceOp);

  // No compaction may be left open, or the next one would be refused as busy.
  assert.equal(session.openTurn, null, "the marker pair must be closed");
});

test("the mechanical fold shrinks the surface and reports its own counters", async () => {
  resetFoldStats();
  const { controller, agent, session } = makeController();
  const before = session.surface.nodes.length;

  const result = await controller.mechanical(agent, new AbortController().signal, undefined, { owner: null });

  const after = session.surface.nodes.length;
  assert.ok(after < before, `surface must shrink (${before} -> ${after})`);
  assert.ok(result.shadowedSeqs.length > 0);
  assert.ok(result.shadowedTokenCount > 0);

  const stats = hookStats();
  assert.equal(stats.mechanicalFolds, 1);
  assert.equal(stats.replacedFolds, 0);
});

test("a replaceDefault fold is counted separately from a manual one", async () => {
  resetFoldStats();
  const { controller, agent } = makeController();

  await controller.mechanical(agent, new AbortController().signal, undefined, { owner: null, replaced: true });

  const stats = hookStats();
  assert.equal(stats.replacedFolds, 1);
  assert.equal(stats.mechanicalFolds, 0);
});

test("the fold leaves the surface untouched when it cannot shrink", async () => {
  resetFoldStats();
  // One node only: there is nothing to compact, and `selectCompactableRange`
  // must refuse rather than replace the only message with a card.
  const session = makeSession([bigMessage(1)]);
  const meter = makeMeter();
  const engine = { compactRegion: async () => null, compactIfNeeded: async () => null, compactNow: async () => null };
  const ctx = makeContext(session, meter, engine);
  const controller = new Controller(ctx, { get: () => settingsSchema({}) }, undefined);
  const agent = makeAgent(session, meter);
  const before = session.surface.nodes.length;

  await assert.rejects(
    () => controller.mechanical(agent, new AbortController().signal, undefined, { owner: null }),
    /可安全折叠的历史不足/
  );
  assert.equal(session.surface.nodes.length, before, "a refused fold must not touch the surface");
  assert.equal(session.log.filter((event) => event.type === "compaction/start").length, 0,
    "a refused fold must not leave a marker behind");
});


test("official summarize input carries a finite inputTokens for DSH 0.4", async () => {
  // DSH 0.4 compaction-basic fits maxTokens from input.inputTokens. The old
  // vendored prepareCompaction omitted it, so official first summarization
  // produced maxTokens: NaN and append('compaction/summary') failed the JSON
  // snapshot check. The summarize callback here mirrors that calculation.
  const messages = [bigMessage(1), bigMessage(2), bigMessage(3), bigMessage(4)];
  const session = makeSession(messages);
  const meter = makeMeter();
  const agent = makeAgent(session, meter);
  const nodes = session.surface.nodes;
  let captured;
  const result = await compactSurfaceRegion({
    meter,
    summarize: async (input) => {
      captured = input;
      assert.equal(typeof input.inputTokens, "number");
      assert.ok(Number.isFinite(input.inputTokens) && input.inputTokens > 0,
        "inputTokens must be finite so DSH 0.4 can fit its output cap");
      const maxTokens = Math.min(2048, Math.floor(131072 - input.inputTokens - Math.min(32768, (131072 - input.inputTokens) / 4)));
      return {
        summary: [{ type: "text", text: "short official summary" }],
        rawOutput: [{ type: "text", text: "short official summary" }],
        llmStreamCall: true,
        provider: "p",
        model: "m",
        maxTokens
      };
    },
    recover: () => false
  }, session, nodes[1], nodes[nodes.length - 1], agent, {
    owner: null,
    stability: "selected-span",
    flush: async () => {}
  }, new AbortController().signal);
  assert.ok(result, "the compaction must commit");
  assert.ok(captured && Number.isFinite(captured.inputTokens));
  const summaryEvent = session.log.find((event) => event.type === "compaction/summary");
  assert.ok(summaryEvent, "compaction/summary must be appended");
  assert.ok(Number.isFinite(summaryEvent.data.maxTokens), "summary maxTokens must be finite");
  assert.doesNotThrow(() => JSON.stringify(summaryEvent.data), "summary event must be JSON serializable");
});

test("the model path is not reachable while nothing is configured", () => {
  const { controller } = makeController();
  // Without a model the request must be routed to the fold rather than failing
  // at request time with an empty provider.
  assert.equal(controller.chooseFor(controller.settings.get()), "ledger");
});

test("state exposes the strategy so the footer can explain itself", () => {
  const { controller } = makeController({ provider: "p", model: "m" });
  const state = controller.state();
  assert.equal(state.engine, "saviour");
  assert.equal(state.config.provider, "p");
  assert.deepEqual(state.job, { phase: "idle", message: "", failures: 0 });
  assert.equal(state.available, false, "no agent is open in this controller");
});

test("one fold at a time per session", async () => {
  resetFoldStats();
  const { controller, agent } = makeController();
  const first = controller.mechanical(agent, new AbortController().signal, undefined, { owner: null });
  // The job's abort controller is set synchronously before the first await, so a
  // second call in the same tick must be refused instead of interleaving markers.
  await assert.rejects(
    () => controller.mechanical(agent, new AbortController().signal, undefined, { owner: null }),
    /该会话已有压缩任务/
  );
  await first;
});

test("cancel aborts a running fold without committing", async () => {
  resetFoldStats();
  const { controller, agent, session } = makeController();
  const abort = new AbortController();
  const running = controller.mechanical(agent, abort.signal, undefined, { owner: null });
  abort.abort(new Error("stop"));
  await assert.rejects(() => running);
  // No card may be committed; a start marker that was written stays closed.
  const summaries = session.log.filter((event) => event.type === "compaction/summary");
  assert.equal(summaries.length, 0, "an aborted fold must not commit a summary");
  const starts = session.log.filter((event) => event.type === "compaction/start");
  const ends = session.log.filter((event) => event.type === "compaction/end");
  assert.equal(starts.length, ends.length, "every start must be matched by an end");
});

test("noteFold counts only the two known kinds", () => {
  resetFoldStats();
  noteFold("manual");
  noteFold("replaced");
  noteFold("idle");
  noteFold("nonsense");
  const stats = hookStats();
  assert.equal(stats.mechanicalFolds, 1, "only an explicit manual fold counts");
  assert.equal(stats.replacedFolds, 1);
  resetFoldStats();
});

test("a model compaction is counted, with its saving derived from before/after", () => {
  resetFoldStats();
  noteModel(100000, 40000);
  const stats = hookStats();
  assert.equal(stats.modelCompactions, 1);
  assert.equal(stats.modelSavedTokens, 60000);
  assert.equal(stats.lastModelBefore, 100000);
  assert.equal(stats.lastModelAfter, 40000);
  assert.equal(stats.modelFailures, 0);
});

test("a model compaction that grew the request reports zero saved, never a negative", () => {
  resetFoldStats();
  // A summarizer can return a card longer than a very short region. A negative
  // "saved" total in the pane would read as a bug rather than as a small region.
  noteModel(5000, 7000);
  const stats = hookStats();
  assert.equal(stats.modelSavedTokens, 0);
  assert.equal(stats.lastModelBefore, 5000);
  assert.equal(stats.lastModelAfter, 7000);
});

test("model savings accumulate across runs while the last-run pair does not", () => {
  resetFoldStats();
  noteModel(100000, 40000);
  noteModel(90000, 30000);
  const stats = hookStats();
  assert.equal(stats.modelCompactions, 2);
  assert.equal(stats.modelSavedTokens, 120000, "both runs add up");
  assert.equal(stats.lastModelBefore, 90000, "the last-run line shows only the newest run");
  assert.equal(stats.lastModelAfter, 30000);
});

test("model compactions split by what triggered them, and the total still adds up", () => {
  resetFoldStats();
  noteModel(100000, 40000, "manual");
  noteModel(80000, 30000, "auto");
  noteModel(60000, 20000, "auto");
  const stats = hookStats();
  // The split answers the two questions the total could not: whether the threshold
  // ever fired on its own, and how much of the spend was the user clicking.
  assert.equal(stats.modelAuto, 2);
  assert.equal(stats.modelManual, 1);
  assert.equal(stats.modelCompactions, 3, "the total must equal the two buckets");
  assert.equal(
    stats.modelAuto + stats.modelManual,
    stats.modelCompactions,
    "a run counted in neither bucket would silently vanish from the pane"
  );
});

test("a run with no known origin counts in the total only", () => {
  resetFoldStats();
  noteModel(1000, 500);
  const stats = hookStats();
  assert.equal(stats.modelCompactions, 1, "an unlabelled run is still a run");
  assert.equal(stats.modelAuto, 0, "guessing 'auto' would overstate the automatic path");
  assert.equal(stats.modelManual, 0, "guessing 'manual' would blame the user for it");
});

test("a fold records the span of the most recent one", () => {
  resetFoldStats();
  noteFold("manual", { beforeTokens: 200000, afterTokens: 30000 });
  const stats = hookStats();
  assert.equal(stats.mechanicalFolds, 1);
  assert.equal(stats.lastFoldBefore, 200000);
  assert.equal(stats.lastFoldAfter, 30000);
  assert.ok(stats.lastFoldAt > 0, "the row shows a time, so one must be recorded");
});

test("a fold reported without numbers keeps the previous last-run reading", () => {
  resetFoldStats();
  noteFold("manual", { beforeTokens: 100000, afterTokens: 20000 });
  // `replaced` is the other bucket on purpose, so assert on it rather than on the
  // manual count — the point of this test is the last-run row, not the split.
  noteFold("replaced");
  const stats = hookStats();
  assert.equal(stats.mechanicalFolds, 1);
  assert.equal(stats.replacedFolds, 1);
  assert.equal(stats.lastFoldBefore, 100000, "an unknown span must not overwrite a known one");
  assert.equal(stats.lastFoldAfter, 20000);
});

test("failures are counted apart from successes", () => {
  resetFoldStats();
  noteModel(100000, 40000);
  noteModelFailure();
  const stats = hookStats();
  assert.equal(stats.modelCompactions, 1, "a failure must not inflate the success count");
  assert.equal(stats.modelFailures, 1);
});

test("the two fold kinds are reported separately, not summed", () => {
  resetFoldStats();
  noteFold("manual");
  noteFold("replaced");
  noteFold("replaced");
  const stats = hookStats();
  assert.equal(stats.mechanicalFolds, 1, "the pane must be able to tell a manual fold from a takeover");
  assert.equal(stats.replacedFolds, 2);
});

test("resetFoldStats clears every counter, including the model ones", () => {
  noteModel(1000, 200);
  noteModelFailure();
  resetFoldStats();
  const stats = hookStats();
  // Each field resets to its own zero: numbers to 0, the model-identity strings to
  // "", and the fallback flag to false. A blanket `= 0` would leave "false" as 0 and
  // make the pane render a boolean as a number.
  for (const [key, value] of Object.entries(stats)) {
    const expected = typeof value === "string" ? "" : typeof value === "boolean" ? false : 0;
    assert.equal(value, expected, `${key} must reset`);
  }
});

test("the last model that ran is recorded, with its separate counters", () => {
  resetFoldStats();
  noteModelTarget({ provider: "workbuddy", model: "space-bunny", reasoningEffort: "low" });
  const stats = hookStats();
  assert.equal(stats.lastModelProvider, "workbuddy");
  assert.equal(stats.lastModelId, "space-bunny");
  assert.equal(stats.lastModelEffort, "low");
  assert.ok(stats.lastModelAt > 0);
  assert.equal(stats.lastModelFellBack, false);
});

test("a fallback run names both the model that failed and the one that answered", () => {
  // Showing only the surviving model would hide that the fallback fired, which is
  // the one thing a two-model configuration exists to make observable.
  resetFoldStats();
  noteModelTarget({
    provider: "q",
    model: "backup",
    fellBack: true,
    failedProvider: "p",
    failedModel: "primary"
  });
  const stats = hookStats();
  assert.equal(stats.lastModelFellBack, true);
  assert.equal(stats.lastModelId, "backup", "the recorded model is the one that answered");
  assert.equal(stats.lastModelFailedId, "primary", "the failure source is kept for display");
  assert.equal(stats.lastModelFailedProvider, "p");
});

test("a later successful run clears the previous fallback flag", () => {
  resetFoldStats();
  noteModelTarget({ provider: "q", model: "backup", fellBack: true, failedProvider: "p", failedModel: "primary" });
  noteModelTarget({ provider: "p", model: "primary" });
  const stats = hookStats();
  assert.equal(stats.lastModelFellBack, false, "the flag describes the run it belongs to, not history");
  assert.equal(stats.lastModelFailedId, "");
});

test("the rescue path receives only its own supplementary prompt", async () => {
  resetFoldStats();
  const { controller, agent } = makeController({
    provider: "p", model: "m", engine: "saviour", mode: "direct",
    officialExtraPrompt: "官方补充", rescueExtraPrompt: "救援补充"
  });
  let captured;
  controller.compressFn = async (ctx, input, owner, options) => {
    captured = options;
    return { summary: [{ type: "text", text: "short summary" }], provider: "p", model: "m" };
  };
  const binding = controller.binding(agent, "zh");
  await controller.rescue(agent, binding, { provider: "p", model: "m" }, new AbortController().signal, true, undefined, undefined, undefined, "manual", "zh");
  assert.ok(captured, "the rescue model path must have been reached");
  assert.equal(captured.extraPrompt, "救援补充", "the rescue leg must not receive the built-in path's supplementary prompt");
  assert.equal(captured.target.provider, "p");
  assert.equal(captured.target.model, "m");
});
