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
import { hookStats, resetFoldStats } from "../lib/ledger/hook.js";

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
  // `mode: "rescue"` is the default, so the official summarizer goes first even
  // though a model is configured — the setting means what it says on both paths.
  assert.equal(job.pendingOfficial, true, "rescue runs the official summarizer first");
  assert.deepEqual(job.pending, { provider: "p", model: "m" }, "the configured model is the rescue target");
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
    /Choose a compaction model in Settings/,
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

/**
 * An agent that refuses to nest maintenance, exactly like the real agent loop.
 *
 * `AgentLoop.runMaintenance` throws `agent "<id>" already has active work` when the
 * phase is not idle. Reproducing that guard is the only way a queueing-level test
 * can see the bug below: the failure is raised by the *second* lease, so a stub
 * that accepts any number of leases hides it completely.
 */
function makeMaintenanceAgent(overrides = {}) {
  const agent = {
    status: "idle",
    inMaintenance: false,
    maintenanceCalls: 0,
    session: {
      id: "s1",
      requestHeader: () => ({ config: { provider: "p", model: "m" } }),
      surface: { nodes: [], replaceGeneration: 0 },
      seq: 0,
      append: () => { throw new Error("no append expected"); }
    },
    runMaintenance(job) {
      if (this.inMaintenance) throw new Error('agent "s1" already has active work');
      this.inMaintenance = true;
      this.maintenanceCalls += 1;
      return Promise.resolve()
        .then(() => job(new AbortController().signal))
        .finally(() => { this.inMaintenance = false; });
    },
    ...overrides
  };
  return agent;
}

/**
 * Queue one manual model compaction and let the controller run it to completion.
 *
 * `request()` dispatches its own `runIdle` microtask when the agent is idle, so the
 * test must not call `runIdle` a second time — two leases in flight is an artifact
 * of the rig, not of the code under test.
 */
/**
 * Queue one manual model compaction and wait until the job reaches a terminal state.
 *
 * The job's own `work` promise rejects when the run fails, which is correct in
 * production — `runIdle` catches it — but awaiting it here would fail the test for
 * the very reason it is trying to observe. Draining timers until the view settles
 * observes the outcome without swallowing anything.
 */
async function runToCompletion(controller, agent) {
  controller.ctx.agents.get = () => agent;
  controller.request("s1", "configured");
  const job = controller.job(agent);
  for (let i = 0; i < 50; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    if (job.view.phase !== "queued" && job.view.phase !== "running") break;
  }
  return controller.state(agent.session.id, "en").job;
}

test("the official path never nests a maintenance lease", async () => {
  // The bug this pins: `runIdle` already holds a maintenance lease, and the
  // official `compactNow` opens another one. Called directly, the inner
  // `runMaintenance` throws `already has active work`, which the official engine
  // re-wraps as ManualCompactionError("busy", "manual compaction requires an idle
  // agent with no waking queued work"). That message blames the *session*, so it
  // sent users hunting through model settings for a fault that was never there.
  const controller = makeController({ provider: "", model: "", mode: "rescue", engine: "auto" });
  const agent = makeMaintenanceAgent();
  let originalCalled = false;
  controller.binding = () => ({
    engine: {},
    ctx: {
      tokenMeter: { measure: () => ({ totalTokens: 0, surfaceTokens: 0, nodes: [] }) },
      sessions: { flush: async () => {} },
      waterfall: (_n, _p, fallback) => fallback()
    },
    fiber: {},
    // Stands in for the captured official entry. The real one opens with
    // `agent.runMaintenance`, so that is what this does.
    originalNow: (target) => {
      originalCalled = true;
      return target.runMaintenance(() => null);
    },
    restore() {}
  });

  const view = await runToCompletion(controller, agent);

  assert.equal(originalCalled, false, "the official entry must not be re-entered inside a lease");
  assert.equal(agent.maintenanceCalls, 1, "exactly one maintenance lease for one manual run");
  assert.equal(view.phase, "done", `expected a completed run, got ${view.phase}: ${view.message}`);
  assert.doesNotMatch(view.message, /already has active work/);
  assert.doesNotMatch(view.message, /requires an idle agent/);
});

test("the official body reports an empty session as nothing to compact", async () => {
  // The same path with no compactable history: it must reach its own body and
  // report the honest answer rather than falling through to the nested entry.
  const controller = makeController({ provider: "", model: "", mode: "rescue", engine: "auto" });
  const agent = makeMaintenanceAgent();
  controller.binding = () => ({
    engine: {},
    ctx: {
      tokenMeter: { measure: () => ({ totalTokens: 0, surfaceTokens: 0, nodes: [] }) },
      sessions: { flush: async () => {} },
      waterfall: (_n, _p, fallback) => fallback()
    },
    fiber: {},
    originalNow: () => { throw new Error("the nested entry must not be used"); },
    restore() {}
  });

  const view = await runToCompletion(controller, agent);

  assert.equal(view.phase, "done", `expected a completed run, got ${view.phase}: ${view.message}`);
  assert.equal(view.message, "No history to compact yet.");
  assert.equal(controller.state(agent.session.id, "zh").job.message, "暂无可压缩的历史。");
});

/**
 * A session stub whose log reports one failed summarizer transaction.
 *
 * `officialFailureIsRetryable` reads `snapshotEvents` to distinguish "the summarizer
 * broke, retrying is safe" from "something was already committed, do not touch it".
 * A stub without that method must be treated as *not* retryable, so every rescue test
 * below needs this shape to be meaningful.
 */
function sessionWithFailedSummarize() {
  return {
    id: "s1",
    requestHeader: () => ({ config: { provider: "p", model: "m" } }),
    surface: { nodes: [], replaceGeneration: 0 },
    seq: 0,
    snapshotEvents: () => [{ type: "compaction/end", data: { error: { message: "summarizer exploded" } } }]
  };
}

/** A controller whose official leg always fails and whose model leg always succeeds. */
function makeRescueRig(settings) {
  const controller = makeController(settings);
  const calls = { official: 0, model: 0 };
  const agent = makeMaintenanceAgent({ session: sessionWithFailedSummarize() });
  controller.binding = () => ({
    engine: {},
    ctx: {
      tokenMeter: { measure: () => ({ totalTokens: 0, surfaceTokens: 0, nodes: [] }) },
      sessions: { flush: async () => {} },
      waterfall: (_n, _p, fallback) => fallback()
    },
    fiber: {},
    originalNow: () => { throw new Error("summarizer exploded"); },
    restore() {}
  });
  // Replace the real official body so the count is observable; the failure is what
  // matters here, not the transaction it would have run.
  controller.officialBody = () => { calls.official++; throw new Error("summarizer exploded"); };
  // The real `rescue()` owns its own view transitions, so the stand-in must too:
  // a stub that only counts calls would leave the official leg's failure in the
  // view and make "did the handoff succeed?" unobservable.
  controller.rescue = async () => {
    calls.model++;
    controller.job(agent).blocked = false;
    controller.job(agent).view = { phase: "done", message: { key: "modelDone" }, failures: 0 };
    return { viaModel: true };
  };
  return { controller, agent, calls };
}

test("a manual model run under rescue tries the official summarizer first", async () => {
  // The whole point of the setting: 官方优先 means the official summarizer runs
  // before the configured model, on the button as much as on the automatic path.
  const { controller, agent, calls } = makeRescueRig({
    provider: "p", model: "m", mode: "rescue", rescueAfterFailures: 1, engine: "saviour"
  });
  const view = await runToCompletion(controller, agent);

  assert.equal(calls.official, 1, "the official summarizer must run first");
  assert.equal(calls.model, 1, "and the model takes over after the configured failures");
  assert.equal(controller.job(agent).view.phase, "done");
});

test("the model is not reached before rescueAfterFailures official failures", async () => {
  // With a threshold of 2 a single failed official attempt is not enough: the run
  // fails and the counter records it, so the next attempt is the one that rescues.
  const { controller, agent, calls } = makeRescueRig({
    provider: "p", model: "m", mode: "rescue", rescueAfterFailures: 2, engine: "saviour"
  });
  const view = await runToCompletion(controller, agent);

  assert.equal(calls.official, 1);
  assert.equal(calls.model, 0, "one failure is below the threshold");
  assert.equal(controller.job(agent).view.failures, 1, "the failure is recorded for the next attempt");
  assert.equal(controller.job(agent).view.phase, "failed");
});

test("reaching the threshold with no rescue model names the missing setting", async () => {
  // Official failed and the counter is at the threshold, but there is no model to
  // hand off to. Reporting the official error alone would hide the real problem.
  const { controller, agent, calls } = makeRescueRig({
    provider: "", model: "", mode: "rescue", rescueAfterFailures: 1, engine: "auto"
  });
  const view = await runToCompletion(controller, agent);

  assert.equal(calls.official, 1);
  assert.equal(calls.model, 0);
  assert.match(view.message, /no rescue model is available.*Choose a compaction model in Settings/);
});

test("direct skips the official summarizer on the manual button too", async () => {
  // `direct` is the other half of the same promise: no official attempt at all.
  const { controller, agent, calls } = makeRescueRig({
    provider: "p", model: "m", mode: "direct", rescueAfterFailures: 2, engine: "saviour"
  });
  const view = await runToCompletion(controller, agent);

  assert.equal(calls.official, 0, "direct must not touch the official summarizer");
  assert.equal(calls.model, 1);
});

test("a committed transaction is never retried through the rescue model", async () => {
  // If the official attempt already wrote a summary, handing the same span to the
  // model would compact it twice. The surface generation moving is the signal that
  // something was committed, and it must stop the handoff.
  const { controller, agent, calls } = makeRescueRig({
    provider: "p", model: "m", mode: "rescue", rescueAfterFailures: 1, engine: "saviour"
  });
  // Simulate a commit: the generation moves between capture and classification.
  const originalOfficialBody = controller.officialBody;
  controller.officialBody = (binding, target, signal, commandId, idle) => {
    target.session.surface.replaceGeneration += 1;
    return originalOfficialBody(binding, target, signal, commandId, idle);
  };
  await runToCompletion(controller, agent);

  assert.equal(calls.model, 0, "a moved surface must not be retried with the model");
  assert.equal(controller.job(agent).view.phase, "failed");
});

test("officialFirst reads the mode, and does not conflate it with `enabled`", () => {
  // `enabled: false` is not either mode. On the automatic path it means "pass
  // straight through to the official engine with no rescue", which is a third
  // outcome — so `officialFirst` must not try to answer for it, or the automatic
  // path silently turns into a model run for a user who switched the plugin off.
  const controller = makeController({ enabled: false, mode: "rescue" });
  assert.equal(controller.officialFirst(controller.settings.get()), true,
    "mode still says official-first; `enabled` is the caller's business");

  const direct = makeController({ enabled: true, mode: "direct" });
  assert.equal(direct.officialFirst(direct.settings.get()), false);

  const rescue = makeController({ enabled: true, mode: "rescue" });
  assert.equal(rescue.officialFirst(rescue.settings.get()), true);
  // `"current"` names its target explicitly and must skip the official leg.
  assert.equal(rescue.officialFirst(rescue.settings.get(), "current"), false);
});

/**
 * The official summarizer is a model compaction.
 *
 * It spends a real request and produces a model-written summary, so the pane's
 * model group is where it belongs. Before this, an official run recorded nothing:
 * `手动压缩` stayed put while the run happened, `共省` never grew, and a failed
 * official attempt — the normal path under `rescue` — did not appear in `失败`.
 * The pane then read as "nothing happened" after a run that cost tokens, which is
 * exactly the kind of dishonest counter this file exists to prevent.
 */
test("a successful official run is counted as a model compaction", async () => {
  resetFoldStats();
  const controller = makeController({ provider: "p", model: "m", mode: "rescue", engine: "saviour" });
  const agent = makeMaintenanceAgent({ session: sessionWithFailedSummarize() });
  // The compaction itself is stubbed, so this only has to model the measurement:
  // a surface that shrinks from 4000 tokens to 1500 when the run completes.
  let compacted = false;
  controller.binding = () => ({
    engine: { summarize: async () => ({ summary: [], provider: "workbuddy", model: "v4.1-flash" }) },
    ctx: {
      tokenMeter: { measure: () => ({ totalTokens: 0, surfaceTokens: compacted ? 1500 : 4000, nodes: [] }) },
      sessions: { flush: async () => {} },
      waterfall: (_n, _p, fallback) => fallback()
    },
    fiber: {},
    originalNow: () => null,
    restore() {}
  });
  // Stand in for the transaction so this test observes accounting, not compaction.
  controller.officialBody = () => {
    compacted = true;
    controller.lastOfficialTarget = { provider: "workbuddy", model: "v4.1-flash" };
    return { compactionId: "c1" };
  };
  await runToCompletion(controller, agent);

  const stats = hookStats();
  assert.equal(stats.modelManual, 1, "the button's official run counts as a manual model run");
  assert.equal(stats.modelFailures, 0, "a successful run is not a failure");
  assert.equal(stats.modelSavedTokens, 2500, "the run records what it saved");
  assert.equal(stats.lastModelId, "v4.1-flash", "the pane must name the model the official route used");
});

test("a failed official attempt counts in 失败, because it spent a request", async () => {
  resetFoldStats();
  const controller = makeController({ provider: "p", model: "m", mode: "rescue", rescueAfterFailures: 5, engine: "saviour" });
  const agent = makeMaintenanceAgent({ session: sessionWithFailedSummarize() });
  controller.binding = () => ({
    engine: {},
    ctx: {
      tokenMeter: { measure: () => ({ totalTokens: 0, surfaceTokens: 4000, nodes: [] }) },
      sessions: { flush: async () => {} },
      waterfall: (_n, _p, fallback) => fallback()
    },
    fiber: {},
    originalNow: () => null,
    restore() {}
  });
  controller.officialBody = () => {
    controller.lastOfficialAttempted = true;
    throw new Error("summarizer exploded");
  };
  await runToCompletion(controller, agent);

  // Below the threshold, so the run fails — but the request was still spent, and
  // that is the number `rescueAfterFailures` is tuned against.
  assert.equal(hookStats().modelFailures, 1, "a spent request is a recorded failure");
});

test("a failure that never reached the summarizer is not counted as spend", async () => {
  resetFoldStats();
  const controller = makeController({ provider: "p", model: "m", mode: "rescue", engine: "saviour" });
  const agent = makeMaintenanceAgent({ session: sessionWithFailedSummarize() });
  controller.binding = () => ({
    engine: {},
    ctx: {
      tokenMeter: { measure: () => ({ totalTokens: 0, surfaceTokens: 4000, nodes: [] }) },
      sessions: { flush: async () => {} },
      waterfall: (_n, _p, fallback) => fallback()
    },
    fiber: {},
    originalNow: undefined, // backend not ready: no request can be made
    restore() {}
  });
  const view = await runToCompletion(controller, agent);

  // Counting this would make 「失败」 depend on configuration state rather than on
  // money actually spent.
  assert.equal(hookStats().modelFailures, 0, "no request, no failure to report");
  assert.match(view.message, /The official Compact backend is not ready/);
});

test("an official run with nothing to compact records no model run", async () => {
  resetFoldStats();
  const controller = makeController({ provider: "p", model: "m", mode: "rescue", engine: "saviour" });
  const agent = makeMaintenanceAgent({ session: sessionWithFailedSummarize() });
  controller.binding = () => ({
    engine: { summarize: async () => { throw new Error("must not be called"); } },
    ctx: {
      tokenMeter: { measure: () => ({ totalTokens: 0, surfaceTokens: 4000, nodes: [] }) },
      sessions: { flush: async () => {} },
      waterfall: (_n, _p, fallback) => fallback()
    },
    fiber: {},
    originalNow: () => null,
    restore() {}
  });
  controller.officialBody = () => null; // the official entry reports "nothing to do"
  const view = await runToCompletion(controller, agent);

  // No compaction ran, so there is nothing to count — an empty session must not
  // inflate the counters the user reads as "how much has this saved me".
  assert.equal(hookStats().modelManual, 0, "an empty run is not a compaction");
  assert.equal(hookStats().modelFailures, 0);
  assert.equal(view.message, "No history to compact yet.");
});
