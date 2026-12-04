/**
 * The manual model button must never fold.
 *
 * The bug this file pins: the footer's "手动模型压缩" posted `action: "configured"`,
 * which only *queued a strategy* — `chooseFor` decided it. With `engine: "auto"`
 * (the default) and no model configured, `chooseFor` answered `"ledger"`, so the
 * button replaced history with a short card while its label promised a summary.
 * The settings pane rendered that same `auto` value on the 模型 side, so the UI
 * showed 模型 and the behaviour was 折页. A fold is irreversible, so this is the
 * worst possible place to guess.
 *
 * The rules now:
 *
 * 1. The model button names the model path, so `engine: "ledger"` — a setting that
 *    describes the *automatic* path — cannot turn it into a fold.
 * 2. With no model configured under `mode: "rescue"`, the official summarizer runs
 *    first, because that is what the setting promises. `direct` skips to the model.
 * 3. A run that has neither an official path nor a model fails with a message.
 *    Failing is better than folding: the user keeps their history and learns why.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { Controller } from "../lib/controller.js";
import { settingsSchema } from "../lib/config.js";

/** A controller with no bindings; only the queueing decision is under test. */
function makeController(settings) {
  const live = settingsSchema(settings);
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect: (fn) => { const dispose = fn(); return typeof dispose === "function" ? dispose : () => {}; },
    on: () => () => {},
    get: () => undefined,
    registry: { values: () => [] },
    llm: { resolveModelInfo: () => Promise.resolve({ context: { contextWindow: 1000000 } }) },
    sessionProjections: { stateOf: () => undefined },
    agents: { get: () => undefined },
    tokenMeter: { measure: () => ({ totalTokens: 0, surfaceTokens: 0, nodes: [] }), estimateMessage: () => 0 },
    waterfall: (_n, _p, fallback) => fallback()
  };
  const controller = new Controller(ctx, { get: () => live }, undefined);
  stubBinding(controller);
  return controller;
}

/**
 * An agent stub whose `status` is never idle, so `request()` queues the work and
 * returns instead of starting it. That keeps every assertion on the *decision*,
 * with no compaction actually running.
 */
function makeBusyAgent() {
  return {
    status: "working",
    session: {
      id: "s1",
      requestHeader: () => ({ config: { provider: "p", model: "m" } }),
      surface: { replaceGeneration: 0 },
      seq: 0
    },
    runMaintenance: async () => undefined
  };
}

/**
 * `request()` calls `binding(agent)` to fail fast when no compaction engine is
 * reachable. These tests are about the queueing decision, so the binding is stubbed
 * to the minimum the decision touches.
 */
function stubBinding(controller) {
  controller.binding = () => ({
    engine: {},
    ctx: { tokenMeter: { measure: () => ({ totalTokens: 0, surfaceTokens: 0, nodes: [] }) } },
    fiber: {},
    originalNow: async () => null,
    restore() {}
  });
}

/** Queue one requested mode and return the resulting job block. */
function queue(controller, agent, mode, engine) {
  controller.ctx.agents.get = () => agent;
  controller.request("s1", mode, engine);
  return controller.job(agent);
}

test("the model button never becomes a fold, even with engine=ledger", () => {
  const controller = makeController({
    provider: "p",
    model: "m",
    replaceDefault: false,
    engine: "ledger"
  });
  const job = queue(controller, makeBusyAgent(), "configured");
  // `engine: "ledger"` describes the automatic path. The button said "model", so a
  // model run is what must be queued.
  assert.equal(job.pendingMechanical, false, "the model button must not queue a fold");
  assert.equal(job.pendingOfficial, false, "a configured model is used directly");
  assert.deepEqual(job.pending, { provider: "p", model: "m" }, "the configured model must be the target");
});

test("replaceDefault does not override an explicit model button", () => {
  const controller = makeController({
    provider: "p",
    model: "m",
    replaceDefault: true,
    engine: "auto"
  });
  const job = queue(controller, makeBusyAgent(), "configured");
  // `replaceDefault` is the hard "never spend tokens" override on the *automatic*
  // path. A click on a button labelled 模型压缩 is a request to spend them.
  assert.equal(job.pendingMechanical, false);
  assert.deepEqual(job.pending, { provider: "p", model: "m" });
});

test("no model configured under rescue runs the official summarizer", () => {
  const controller = makeController({ provider: "", model: "", mode: "rescue", engine: "auto" });
  const job = queue(controller, makeBusyAgent(), "configured");
  // Previously this folded. `rescue` promises the official engine first, and that
  // path needs no configured model at all.
  assert.equal(job.pendingOfficial, true, "the official summarizer must be queued");
  assert.equal(job.pendingMechanical, false, "and it must not be a fold");
  assert.equal(job.pending, undefined, "there is no model target");
});

test("no model configured under direct fails instead of folding", () => {
  const controller = makeController({ provider: "", model: "", mode: "direct", engine: "auto" });
  const agent = makeBusyAgent();
  controller.ctx.agents.get = () => agent;
  // `direct` means "use the backup model, the official summarizer does not take
  // part" — so with no model there is nothing to run, and saying so is the honest
  // answer. Folding would destroy history the user did not ask to lose.
  assert.throws(
    () => controller.request("s1", "configured"),
    /请先在设置/,
    "a direct run with no model must report the missing model"
  );
});

test("the mechanical button still folds with no model configured", () => {
  const controller = makeController({ provider: "", model: "", mode: "rescue", engine: "saviour" });
  const job = queue(controller, makeBusyAgent(), "mechanical");
  // The second button is labelled 手动机械压缩: it must always fold, regardless of
  // the engine setting or whether a model exists.
  assert.equal(job.pendingMechanical.replaced, false, "a manual fold is not a replaceDefault takeover");
  assert.equal(job.pendingOfficial, false);
});

test("/compact-manager saviour with no model still folds, because the command names ledger/auto", () => {
  const controller = makeController({ provider: "", model: "", mode: "rescue", engine: "auto" });
  const job = queue(controller, makeBusyAgent(), "configured", "ledger");
  // An explicit `ledger` argument is the user naming the fold on the command line.
  assert.ok(job.pendingMechanical, "the explicit ledger argument must fold");
});
