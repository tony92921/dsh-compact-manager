/**
 * One controller for both compaction strategies.
 *
 * Both strategies wrap the same `@deepseek-ai/dsh-compaction-basic` engine, and
 * they need different entry points to do it:
 *
 * - The model path replaces `compactRegion` / `compactIfNeeded` / `compactNow` so
 *   every path runs its own multi-chunk model summarizer.
 * - The mechanical path patches `engine.summarize` so a fold can short-circuit it,
 *   and reaches `/compact-manager ledger` without going through the model wrapper.
 *
 * Two independent wrappers cannot coexist cleanly: whichever installs second
 * shadows the first, so the mechanical path would have to restore prototype
 * methods at call time to reach its own code. One wrapper owns all three entry
 * points here and chooses a strategy per call, so the fold is a first-class
 * sibling of the model path instead of something layered underneath it.
 *
 * Strategy selection (`chooseFor` picks the engine; `compactionMode` decides how
 * that engine spends its turn):
 *
 * | setting            | automatic pressure/overflow | `/compact`, `/compact-manager` (no arg) |
 * |--------------------|-----------------------------|----------------------------------------|
 * | `replaceDefault`   | mechanical fold             | per `engine`                           |
 * | `mode: direct`     | backup model                | per `engine`                           |
 * | `mode: rescue`     | official, model after N fail| per `engine`                           |
 * | `engine: ledger`   | n/a                         | mechanical fold                        |
 * | `engine: saviour`  | n/a                         | backup model                           |
 * | `engine: auto`     | n/a                         | model if one is configured, else fold   |
 *
 * The two footer buttons are NOT in this table on purpose: each names its own
 * strategy, so a button labelled 手动模型压缩 passes `"saviour"` explicitly and can
 * never be turned into a fold by `engine` or `replaceDefault`. Folding is
 * irreversible, so a label that promises a summary must not be overridable.
 *
 * But `engine` is where that stops. 压缩方式 still governs *how* the button
 * compacts, exactly as it governs the automatic path: under `rescue` the official
 * summarizer runs first and the configured model rescues after
 * `rescueAfterFailures` recorded failures; under `direct` the model is used with
 * no official attempt at all. One setting, one meaning, both paths — two readings
 * of the same word is the bug this rule exists to prevent.
 *
 * A fold and a model compaction both go through `compactSurfaceRegion`, so both
 * write the same `compaction/start` + `compaction/summary` + `compaction/end`
 * marker triple and the same surface-op shape. Only the summarizer differs.
 */

import { SessionId } from "@deepseek-ai/dsh-session";
import { scopeChainOf, scopeOf } from "@deepseek-ai/dsh-scope";
import { errorChain } from "@deepseek-ai/dsh-llm";
import { appendExtraToSummarizationInput, compactSurfaceRegion, compress, selectCompactableRange } from "./compact-core.js";
import { PressureMeter } from "./pressure.js";
import { foldSummary, formatFoldHeadline, formatTokenCount } from "./ledger/fold.js";
import { hookStats, noteFold, noteModel, noteModelFailure, noteModelTarget } from "./ledger/hook.js";
import { DEFAULTS } from "./config.js";
import { readSessionProjection } from "./ledger/ctx.js";
import { resolveThreshold } from "./threshold.js";
import { hostError, hostMessage, hostText, localizedErrorTree } from "./host-messages.js";
import { resolveLocale } from "./locale.js";

const inactive = () => ({ view: { phase: "idle", message: "", failures: 0 }, blocked: false });

function renderJob(view, locale) {
  const { message, kind, stage, ...rest } = view;
  const text = typeof message === "string" ? message
    : "error" in message ? errorChain(localizedErrorTree(message.error, locale))
    : message.fold ? formatFoldHeadline(message.fold, locale)
    : hostText(locale, message.key, message.params) + (message.suffix ?? "");
  return {
    ...rest,
    message: text,
    ...(view.phase === "running" && kind ? { kind } : {}),
    ...(view.phase === "running" && stage ? { stage } : {})
  };
}

/**
 * Whether a job has work waiting to start.
 *
 * One predicate instead of repeating `pending || pendingMechanical || ...` at every
 * hook: a queue check that forgets one of the strategies lets a second compaction
 * start on top of the first, and the missed branch is always the newest one.
 */
const queued = (job) => Boolean(job && (job.pending || job.pendingMechanical || job.pendingOfficial));

export class Controller {
  /** Engine bindings keyed by the owning fiber, so HMR and disposal can restore them. */
  bindings = new Map();
  jobs = new Map();
  disposed = false;

  /**
   * @param ctx - plugin context; supplies the registry, events and services.
   * @param settings - live merged settings accessor.
   * @param routes - optional fiber-owned compaction route registry.
   */
  constructor(ctx, settings, routes) {
    this.ctx = ctx;
    this.settings = settings;
    this.routes = routes;
    this.pressure = new PressureMeter(ctx);
    const scan = () => {
      if (!this.disposed) this.scan();
    };
    ctx.on("internal/status", () => queueMicrotask(scan), { global: true });
    ctx.on("agent/created", async () => {
      scan();
    }, { global: true });
    ctx.on("agent/disposed", ({ agent }) => {
      this.jobs.get(agent.session.id)?.abort?.abort();
      this.jobs.delete(agent.session.id);
    }, { global: true });
    ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
      const job = this.jobs.get(agent.session.id);
      if (queued(job)) await this.runPending(agent, signal, false);
      return next();
    }, { global: true, prepend: true });
    ctx.on("agent/status", ({ agent, status }) => {
      const job = this.jobs.get(agent.session.id);
      if (status === "idle" && queued(job)) {
        queueMicrotask(() => {
          void this.runIdle(agent);
        });
      }
    }, { global: true });
    ctx.effect(() => async () => {
      this.disposed = true;
      const locale = this.locale();
      for (const job of this.jobs.values()) job.abort?.abort(hostError(locale, "unloaded"));
      for (const binding of this.bindings.values()) binding.restore();
      await Promise.allSettled([...this.jobs.values()].map((job) => job.work));
      this.jobs.clear();
      this.bindings.clear();
    });
    scan();
  }

  locale() {
    return this.settings.getLocale?.() ?? resolveLocale(this.settings.get().locale);
  }

  job(agent) {
    let job = this.jobs.get(agent.session.id);
    if (!job) {
      job = inactive();
      this.jobs.set(agent.session.id, job);
    }
    return job;
  }

  /**
   * Queue one compaction through the button path and wait for its outcome.
   *
   * A command is the same intent as the click that sits in the composer: it must
   * coalesce with a running turn, queue behind an active step, and report through
   * one job view. Reusing `request()` is what guarantees that; the only addition
   * here is a promise for the command's reply, because `request()` returns the
   * queued state before the work starts.
   *
   * Resolves `{ result }` on success, `{ error }` when the run failed, and
   * `{ queued: true }` when the agent was busy and the work is still pending —
   * reporting a result for that case would claim a compaction that has not run.
   */
  async requestAndWait(id, mode, engine, commandId, signal, locale = this.locale()) {
    const agent = this.ctx.agents.get(SessionId(id));
    if (!agent) throw hostError(locale, "openSession");
    const before = this.job(agent);
    const started = before.work;
    this.request(id, mode, engine, commandId, locale);
    const job = this.job(agent);
    // `request()` starts an idle agent's run from a microtask, so the work
    // promise does not exist yet on the synchronous path. Yield once to let that
    // microtask install it before deciding the agent was merely busy.
    await Promise.resolve();
    if (job.work === undefined || job.work === started) {
      // Busy agent: `request()` queued the work and it will start at the next
      // step boundary or when the agent reports idle. Reporting an outcome now
      // would describe a compaction that has not run.
      return { queued: true };
    }
    const work = job.work;
    try {
      const result = await work;
      return { result };
    } catch (error) {
      if (signal?.aborted) return { error: hostError(locale, "cancelled") };
      return { error };
    }
  }

  /**
   * Install or refresh the per-instance wrapper on every live compaction engine.
   *
   * Each official engine fiber is decorated in place — no prototype, Loader row
   * or core-file mutation — and a dead fiber's binding is restored and dropped.
   * `compactNow` is what the manual buttons and `/compact` reach;
   * `compactRegion` is the automatic and overflow path; `compactIfNeeded` primes
   * the pressure meter before the official synchronous threshold check.
   */
  scan() {
    for (const [fiber, binding] of this.bindings) {
      if (fiber.uid === null) {
        binding.restore();
        this.bindings.delete(fiber);
      }
    }
    for (const runtime of this.ctx.registry.values()) {
      for (const fiber of runtime.fibers) {
        const entry = fiber.entry;
        if (fiber.uid === null || this.bindings.has(fiber) || entry?.options.name !== "@deepseek-ai/dsh-compaction-basic") continue;
        const engine = fiber.ctx.get("compaction");
        if (!engine || typeof engine.compactRegion !== "function" || typeof engine.compactIfNeeded !== "function") continue;
        const originalRegion = engine.compactRegion;
        const originalIfNeeded = engine.compactIfNeeded;
        const ownRegion = Object.getOwnPropertyDescriptor(engine, "compactRegion");
        const ownNeeded = Object.getOwnPropertyDescriptor(engine, "compactIfNeeded");
        const ownNow = Object.getOwnPropertyDescriptor(engine, "compactNow");
        // The official manual entry, captured before the wrapper below replaces it.
        // The model button needs it to honour `mode: "rescue"`: run the official
        // summarizer first and only fall back to the configured model when it fails.
        const originalNow = engine.compactNow;
        // The official summarizer is wrapped below so a user-supplied extra
        // prompt reaches both the built-in automatic path (which runs through
        // the engine's own compactRegion) and the plugin's official-first path.
        const ownSummarize = Object.getOwnPropertyDescriptor(engine, "summarize");
        const originalSummarize = typeof engine.summarize === "function" ? engine.summarize : undefined;
        const self = this;
        const binding = { engine, ctx: fiber.ctx, fiber, originalNow, restore() {} };

        const region = async function (start, end, agent, signal) {
          const job = self.job(agent);
          const config = self.settings.get();
          if (job.blocked && config.enabled) throw hostError(self.locale(), "blocked");
          signal ??= new AbortController().signal;
          // `replaceDefault` is the hard override: no automatic path may call a
          // model while it is on, which is what makes "never spend tokens on
          // compaction" a promise the plugin can keep.
          if (config.replaceDefault) {
            return self.mechanical(agent, signal, undefined, { owner: "current-turn", range: { start, end }, replaced: true });
          }
          const route = config.enabled ? self.routes?.resolve(agent) : undefined;
          // `direct` decided here through the same predicate the manual button uses,
          // so 「官方优先」 cannot drift into two meanings. A route lease pins an exact
          // target for this session, which is itself a decision not to consult the
          // official summarizer.
          //
          // `enabled: false` is not either mode: the plugin is off, so the automatic
          // path passes straight through to the official engine below with no rescue.
          if (config.enabled && (!self.officialFirst(config) || route)) {
            return self.rescue(agent, binding, route?.target ?? self.configured(config), signal, false, { start, end }, undefined, route, "auto");
          }
          const generation = agent.session.surface.replaceGeneration;
          const firstEvent = agent.session.seq;
          // The official summarizer is a model compaction, so the automatic official
          // run is priced and counted exactly like the model path. Leaving it out
          // made 「接管压缩」 undercount every compaction the official engine handled.
          const before = self.measureSurface(binding, agent);
          self.lastOfficialAttempted = false;
          self.lastOfficialTarget = undefined;
          try {
            const result = await originalRegion.call(this, start, end, agent, signal);
            job.view.failures = 0;
            if (result) {
              const afterTokens = before.fixed + before.meter.measure(agent.session).surfaceTokens;
              noteModel(before.tokens, afterTokens, "auto");
              noteModelTarget(self.lastOfficialTarget ?? {});
            }
            self.lastOfficialTarget = undefined;
            return result;
          } catch (error) {
            const attempted = self.lastOfficialAttempted;
            self.lastOfficialAttempted = false;
            self.lastOfficialTarget = undefined;
            // Never retry a partial commit, cancellation, or unmatched transaction.
            if (signal.aborted || agent.session.surface.replaceGeneration !== generation) throw error;
            const events = agent.session.snapshotEvents(firstEvent);
            if (!events.some((event) => event.type === "compaction/end" && event.data.error)
              || events.some((event) => event.type === "compaction/summary")) throw error;
            job.view.failures++;
            // The attempt spent a request, so it counts even though the run failed.
            // Gated on the same flag the manual path uses, so a failure that never
            // reached the summarizer is not reported as spend.
            if (attempted) noteModelFailure();
            // The threshold is configurable because "official first" has a real cost:
            // every failed attempt is a full request spent on a summarizer that did
            // not work. Users who would rather not pay that twice can set it to 1.
            const live = self.settings.get();
            if (!live.enabled || job.view.failures < live.rescueAfterFailures) throw error;
            return self.rescue(agent, binding, self.configured(live), signal, false, undefined, undefined, undefined, "auto");
          }
        };

        const needed = async function (agent, trigger, signal) {
          if (self.job(agent).blocked && self.settings.get().enabled) return null;
          // Prime metadata before the official synchronous pressure check. Failure
          // to resolve it leaves the original check and context-overflow recovery intact.
          try {
            await self.pressure.refresh(agent.session, self.current(agent), signal);
          } catch (error) {
            if (signal?.aborted) throw error;
          }
          // The official engine freezes its own `thresholdRatio` / `headroomTokens` /
          // `retainRatio` at construction, so a settings page cannot change them
          // through the engine's Config. When the override is on, this plugin runs
          // the pressure decision itself with the configured numbers.
          const override = self.thresholdOverride(agent);
          if (override && trigger === "pressure") return self.pressureStep(agent, override, binding, signal);
          return originalIfNeeded.call(this, agent, trigger, signal);
        };

        const now = function (agent, signal, sourceCommandId) {
          signal.throwIfAborted();
          const config = self.settings.get();
          const chosen = self.chooseFor(config);
          return agent.runMaintenance((agentSignal) => {
            const merged = AbortSignal.any([signal, agentSignal]);
            if (chosen === "ledger") {
              return self.mechanical(agent, merged, sourceCommandId, { owner: null, replaced: config.replaceDefault });
            }
            return self.rescue(agent, binding, self.configured(config), merged, true, undefined, sourceCommandId, undefined, "manual");
          });
        };

        engine.compactRegion = region;
        engine.compactIfNeeded = needed;
        engine.compactNow = now;
        let summarize;
        if (originalSummarize) {
          summarize = function (input, agent, signal) {
            const next = appendExtraToSummarizationInput(input, self.settings.get().officialExtraPrompt);
            return originalSummarize.call(this, next, agent, signal);
          };
          engine.summarize = summarize;
        }
        binding.restore = function restore() {
          if (Object.getOwnPropertyDescriptor(engine, "compactRegion")?.value === region) {
            if (ownRegion) Object.defineProperty(engine, "compactRegion", ownRegion);
            else Reflect.deleteProperty(engine, "compactRegion");
          }
          if (Object.getOwnPropertyDescriptor(engine, "compactIfNeeded")?.value === needed) {
            if (ownNeeded) Object.defineProperty(engine, "compactIfNeeded", ownNeeded);
            else Reflect.deleteProperty(engine, "compactIfNeeded");
          }
          if (Object.getOwnPropertyDescriptor(engine, "compactNow")?.value === now) {
            if (ownNow) Object.defineProperty(engine, "compactNow", ownNow);
            else Reflect.deleteProperty(engine, "compactNow");
          }
          if (summarize && Object.getOwnPropertyDescriptor(engine, "summarize")?.value === summarize) {
            if (ownSummarize) Object.defineProperty(engine, "summarize", ownSummarize);
            else Reflect.deleteProperty(engine, "summarize");
          }
        };
        this.bindings.set(fiber, binding);
      }
    }
  }

  /**
   * The configured trigger, or `undefined` when the official thresholds should rule.
   *
   * `thresholdOverride` defaults to on so the settings page is authoritative the
   * moment a field is edited. Its trigger defaults track compaction-basic in DSH
   * 0.4.0-rc.1 (`0.9` / `32768`); `retainRatio` is this plugin's own tail budget.
   */
  thresholdOverride(agent) {
    const config = this.settings.get();
    if (!config.thresholdOverride) return undefined;
    return {
      thresholdRatio: config.thresholdRatio,
      headroomTokens: config.headroomTokens,
      retainRatio: config.retainRatio
    };
  }

  /**
   * Resolve the trigger for one agent, priced against its routed model.
   *
   * @returns the `resolveThreshold` spec, or `undefined` when no capacity is known.
   */
  async spec(agent, signal) {
    const target = this.current(agent);
    if (!target?.provider || !target.model) return undefined;
    let info;
    try {
      info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal);
    } catch {
      return undefined;
    }
    const window = info?.context?.contextWindow;
    if (!window) return undefined;
    // The routed envelope's own cap still prices the retained-tail budget; the
    // trigger itself no longer deducts it on compaction-basic 0.4.0-rc.1.
    const header = agent.session.requestHeader();
    const reserved = header?.config?.maxTokens ?? info?.defaultMaxTokens ?? 0;
    const settings = this.thresholdOverride(agent)
      ?? { thresholdRatio: DEFAULTS.thresholdRatio, headroomTokens: DEFAULTS.headroomTokens, retainRatio: DEFAULTS.retainRatio };
    return resolveThreshold(window, reserved, settings);
  }

  /**
   * Run the automatic pressure decision with this plugin's thresholds.
   *
   * Replaces the official `compactIfNeeded("pressure", …)` body, which reads the
   * engine's frozen config. The order of operations is the same as the official
   * one — prune, re-measure, then decide — because the pruner can drop the request
   * below the trigger on its own, and skipping it would compact a request that no
   * longer needs it.
   *
   * @returns the compaction result, or `null` when the request is under the trigger.
   */
  async pressureStep(agent, override, binding, signal) {
    const spec = await this.spec(agent, signal);
    if (!spec || spec.known === false) return null;
    const meter = binding.ctx.tokenMeter;
    let measurement = meter.measure(agent.session);
    if (measurement.totalTokens < spec.thresholdTokens) return null;

    const prune = binding.ctx.get("toolResultPruner");
    if (prune?.pruneSession) {
      try {
        prune.pruneSession(agent.session);
        measurement = meter.measure(agent.session);
      } catch {
        // A pruner that refuses is not a reason to skip compaction entirely; the
        // threshold check below still runs on the unpruned measurement.
      }
    }
    if (measurement.totalTokens < spec.thresholdTokens) return null;

    const range = selectCompactableRange(agent.session, measurement, spec.retainTokens, this.locale());
    if (!range) return null;
    return this.compactRegionFor(binding, range.start, range.end, agent, signal);
  }

  /**
   * Reach the plugin's own `compactRegion` wrapper on one engine binding.
   *
   * Kept as a method so `pressureStep` cannot accidentally call the *original*
   * region — doing so would run the official summarizer and skip both strategies.
   */
  compactRegionFor(binding, start, end, agent, signal) {
    const current = binding.engine.compactRegion;
    if (typeof current !== "function") throw hostError(this.locale(), "engineNotReady");
    return current.call(binding.engine, start, end, agent, signal);
  }

  /** The engine this agent's compaction call must reach. */
  binding(agent, locale = this.locale()) {
    this.scan();
    const chain = scopeChainOf(agent);
    const ranked = [...this.bindings.values()].map((binding) => {
      const scope = scopeOf(binding.ctx);
      return { binding, rank: scope === undefined ? chain.length : chain.indexOf(scope) };
    }).filter((entry) => entry.rank >= 0).sort((a, b) => a.rank - b.rank);
    const matches = ranked.filter((entry) => entry.rank === ranked[0]?.rank).map((entry) => entry.binding);
    if (matches.length !== 1) throw hostError(locale, "officialBinding", { count: matches.length });
    return matches[0];
  }

  /**
   * Which strategy one manual call uses. See the table in the module comment.
   *
   * @param config - live merged settings.
   * @param explicit - engine named on the command line, overriding the setting.
   * @returns `"ledger"` for the mechanical fold, `"saviour"` for the model path.
   */
  chooseFor(config, explicit) {
    if (explicit === "ledger" || explicit === "saviour") return explicit;
    if (config.replaceDefault) return "ledger";
    if (config.engine === "ledger" || config.engine === "saviour") return config.engine;
    // `auto` is the only value that guesses, and it guesses *fold* when no model is
    // configured. The settings pane renders `auto` on the 模型 side, so a user who
    // never touched the choice saw 模型 while the button folded; the pane now shows
    // the same answer this function gives.
    return config.provider && config.model ? "saviour" : "ledger";
  }

  configured(config = this.settings.get()) {
    const { provider, model, reasoningEffort } = config;
    return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
  }

  /**
   * The ordered list of models to try for one compaction run.
   *
   * Model 1 is the configured saviour model; model 2 is the optional fallback. A
   * fallback is only included when it is fully specified — half a target would fail
   * at request time with a "please choose a model" error *after* model 1 had already
   * burned its attempt, which is worse than not having a fallback at all.
   *
   * A duplicate fallback is dropped rather than kept: retrying the identical
   * provider/model after a failure just spends the same error twice.
   *
   * @returns a non-empty array when any model is configured, otherwise empty.
   */
  targets(config = this.settings.get()) {
    const primary = this.configured(config);
    const list = primary.provider && primary.model ? [primary] : [];
    const { fallbackProvider, fallbackModel, fallbackReasoningEffort } = config;
    if (fallbackProvider && fallbackModel) {
      const same = list.some((target) => target.provider === fallbackProvider && target.model === fallbackModel);
      if (!same) {
        list.push({
          provider: fallbackProvider,
          model: fallbackModel,
          ...(fallbackReasoningEffort ? { reasoningEffort: fallbackReasoningEffort } : {})
        });
      }
    }
    return list;
  }

  /**
   * The models to try for one run, given what the caller already selected.
   *
   * A route lease pins an exact provider/model for the whole compaction, so when one
   * is active the fallback must not override it: the lease exists precisely to keep
   * the summary priced and routed against one model. In that case only the leased
   * target is offered.
   *
   * @param target - the already-resolved primary (from the lease, or the context).
   * @param route - optional route lease.
   */
  targetCandidates(target, route) {
    if (route) return [target];
    const primary = target?.provider && target.model ? [target] : [];
    const list = [...this.targets()];
    // `targets()` may have a different primary than the caller's (the caller can
    // pass the conversation model for a one-off `/compact-manager current`), so keep the
    // caller's choice first and append whatever the fallback chain adds.
    const ordered = primary.length ? [target, ...list] : list;
    const seen = new Set();
    return ordered.filter((entry) => {
      if (!entry?.provider || !entry.model) return false;
      const key = entry.provider + "/" + entry.model;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * Summarize with a fallback: model 1, then model 2 if it failed.
   *
   * The fallback lives *inside* the summarize callback rather than around
   * `compactSurfaceRegion`, and that placement is the whole design:
   *
   * - `compactSurfaceRegion` writes a compaction marker triple and a surface replace
   *   per attempt. Wrapping it would mean a failed model 1 leaves a marker pair that
   *   the next attempt must clean up, and a partial commit cannot be retried at all.
   * - Retrying inside the callback means the transaction sees exactly one summarize
   *   call. Whichever model produced the text, the surface op and markers are
   *   written once, by the same code path that already passes its stability checks.
   *
   * A cancelled run never falls through to model 2: the user asked to stop, and
   * silently spending a second request on the backup model is the opposite of that.
   *
   * @param options.targets - ordered models; index 0 is model 1.
   * @returns the `compress` result of whichever model succeeded.
   */
  async compressWithFallback(ctx, input, agent, options) {
    const targets = options.targets ?? [];
    const locale = options.locale ?? this.locale();
    if (!targets.length) throw hostError(locale, "chooseModel");
    // Resolved per call through this field so a test can substitute the model call
    // without patching the module graph. Production leaves it as the real import.
    const call = this.compressFn ?? compress;
    let lastError;
    for (const [index, target] of targets.entries()) {
      const { targets: _ignored, ...rest } = options;
      try {
        const result = await call(ctx, input, agent, { ...rest, target, locale });
        if (index > 0) {
          this.job(agent).view = {
            ...this.job(agent).view,
            stage: undefined,
            message: hostMessage("fallbackDone", { model: target.model })
          };
          // Remembered for the caller's `noteModelTarget` call: it runs after the
          // transaction commits, by which point only the surviving model is in the
          // result, so the fact that a fallback happened would otherwise be lost.
          this.lastFallback = {
            used: true,
            failedProvider: targets[0].provider,
            failedModel: targets[0].model
          };
        }
        return result;
      } catch (error) {
        // A user cancellation is final; a fallback would contradict the request.
        if (options.signal?.aborted) throw error;
        lastError = error;
        const remaining = targets.length - index - 1;
        if (remaining > 0) {
          const next = targets[index + 1];
          this.job(agent).view = {
            ...this.job(agent).view,
            stage: undefined,
            message: hostMessage("fallbackRetry", { model: target.model, next: next.model })
          };
        }
      }
    }
    throw lastError;
  }

  /**
   * Price the conversation surface the way every compaction path reports it.
   *
   * The model path, the fold and the official summarizer all show "before → after"
   * on the same footer, so they must all price the same quantity: the routed
   * request envelope's tool schemas plus the metered surface. When only the model
   * path did this, an official run had no numbers to record at all, which is why
   * its savings never reached the pane.
   *
   * @returns `{ meter, header, fixed, tokens }`; `tokens` already includes `fixed`.
   */
  measureSurface(binding, agent) {
    const meter = binding.ctx.tokenMeter;
    const header = agent.session.requestHeader();
    // Provider usage is a calibration anchor, not a measurement of immutable
    // overhead. Price the actual tool schemas instead, matching token-meter.
    const tools = header?.tools;
    const fixed = tools?.length ? Math.ceil(JSON.stringify(tools).length / 4) + 4 : 0;
    return { meter, header, fixed, tokens: fixed + meter.measure(agent.session).surfaceTokens };
  }

  direct(config = this.settings.get()) {
    return config.enabled && config.mode === "direct";
  }

  /**
   * Whether one model-path compaction tries the official summarizer first.
   *
   * The single answer both paths read, so 「官方优先」 cannot come to mean one
   * thing on the automatic path and another on a button. `mode: "rescue"` — the
   * default — tries the official summarizer and hands over to the configured model
   * only after `rescueAfterFailures` recorded failures; `mode: "direct"` goes
   * straight to the model with no official attempt.
   *
   * This deliberately does not consult `enabled`. That flag governs the automatic
   * path only, where "off" means pass straight through to the official engine with
   * no rescue at all — a different outcome from either mode, so folding it in here
   * would make `officialFirst` mean something it does not.
   *
   * @param config - resolved settings.
   * @param mode - the manual entry's dispatch mode, when known. `"current"` names
   *               its target explicitly (the conversation's own model, this run
   *               only, offered after a failure), so it skips the official leg:
   *               re-running the thing that just failed is not a rescue.
   */
  officialFirst(config = this.settings.get(), mode) {
    if (mode === "current") return false;
    return config.mode !== "direct";
  }

  current(agent) {
    const routed = this.routes?.resolve(agent);
    if (routed) return routed.context;
    const projection = readSessionProjection(this.ctx, agent.session, "modelSelection");
    const target = projection?.pending ?? projection?.next ?? projection?.lastUsed ?? agent.session.requestHeader()?.config ?? agent.options;
    return target?.provider && target.model
      ? { provider: target.provider, model: target.model, ...(target.reasoningEffort ? { reasoningEffort: String(target.reasoningEffort) } : {}) }
      : undefined;
  }

  state(id, locale = this.locale()) {
    const agent = id ? this.ctx.agents.get(SessionId(id)) : undefined;
    let available = false;
    if (agent) {
      try {
        this.binding(agent, locale);
        available = true;
      } catch {}
    }
    return {
      config: this.settings.get(),
      available,
      engine: this.chooseFor(this.settings.get()),
      job: {
        ...renderJob(agent ? this.job(agent).view : inactive().view, locale),
        ...(agent && this.current(agent) ? { current: this.current(agent) } : {})
      }
    };
  }

  async context(id) {
    const agent = id ? this.ctx.agents.get(SessionId(id)) : undefined;
    if (!agent) return;
    const target = this.current(agent);
    try {
      const value = await this.pressure.refresh(agent.session, target);
      return JSON.stringify(target) === JSON.stringify(this.current(agent)) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Queue one manual compaction.
   *
   * `mode` is one of:
   * - `"configured"` — the model configured for compaction (the first button).
   * - `"current"` — this run only, use the conversation's own model.
   * - `"mechanical"` — the second button: local fold, no model, no tokens.
   * - `"cancel"` — abort the queued or running job.
   *
   * The first button is a *model* compaction, so it never becomes a fold: with no
   * model configured it fails with a message instead of silently replacing history
   * with a short card. `engine: "ledger"` governs the automatic path only.
   *
   * Under `mode: "rescue"` the button follows the same promise the setting makes —
   * the official summarizer runs first and the configured model is the fallback,
   * so a user who never configured a model still gets the官方 path rather than an
   * error. `mode: "direct"` skips straight to the configured model.
   *
   * @param engine - optional engine override that wins over the setting, so a
   *                 command argument can pick a strategy for one run without
   *                 writing it back. Ignored by `"mechanical"`, which is already
   *                 an explicit choice.
   * @param commandId - the invoking command, recorded on the compaction events
   *                 so the session log can attribute the run. Absent for clicks.
   * @param locale - effective locale of the requester.
   */
  request(id, mode, engine, commandId, locale = this.locale()) {
    const agent = this.ctx.agents.get(SessionId(id));
    if (!agent) throw hostError(locale, "openSession");
    const job = this.job(agent);
    if (mode === "cancel") {
      job.blocked = false;
      job.pending = undefined;
      job.pendingRoute = undefined;
      job.pendingMechanical = false;
      job.pendingOfficial = false;
      job.pendingCommandId = undefined;
      job.pendingLocale = undefined;
      job.abort?.abort(hostError(locale, "userCancelled"));
      if (!job.abort) job.view = { phase: "idle", message: hostMessage("cancelled"), failures: job.view.failures };
      return this.state(id, locale);
    }
    if (job.pending || job.pendingMechanical || job.abort) throw hostError(locale, "existingJob");
    this.binding(agent, locale);
    const config = this.settings.get();

    if (mode !== "mechanical") {
      // An explicit `/compact ledger` must fold on this run only: the setting is
      // not rewritten, so the next click still follows the pane.
      //
      // The two model buttons name the model path themselves, so they are their own
      // explicit choice: `engine: "ledger"` decides the *automatic* path and must
      // not turn "手动模型压缩" into a fold behind a label that promised a summary.
      const explicit = engine ?? (mode === "configured" || mode === "current" ? "saviour" : undefined);
      const chosen = this.chooseFor(config, explicit);
      if (chosen === "saviour") {
        const route = this.routes?.resolve(agent);
        const target = route?.target ?? (mode === "current" ? this.current(agent) : this.configured(config));
        const hasModel = Boolean(target?.provider && target.model);
        // `mode: "current"` named its target explicitly, so it skips the official leg.
        // Everything else follows the one rule both paths share.
        const officialFirst = this.officialFirst(config, mode);
        if (!hasModel && !officialFirst) throw hostError(locale, "chooseModel");
        job.pending = hasModel ? target : undefined;
        job.pendingRoute = route;
        job.pendingMechanical = false;
        job.pendingOfficial = officialFirst;
      } else {
        // The first button follows the engine setting, so with `ledger` selected
        // it must fold rather than reach for a model the user did not choose.
        job.pending = undefined;
        job.pendingRoute = undefined;
        job.pendingOfficial = false;
        job.pendingMechanical = { replaced: config.replaceDefault };
      }
    } else {
      job.pending = undefined;
      job.pendingRoute = undefined;
      job.pendingOfficial = false;
      job.pendingMechanical = { replaced: false };
    }
    job.blocked = false;
    job.pendingCommandId = commandId;
    job.pendingLocale = locale;
    job.view = {
      phase: "queued",
      message: hostMessage(agent.status === "idle"
        ? (job.pendingMechanical ? "preparingFold" : job.pendingOfficial ? "preparingOfficial" : "preparingModel")
        : "queuedJob"),
      failures: job.view.failures
    };
    if (agent.status === "idle") queueMicrotask(() => { void this.runIdle(agent); });
    return this.state(id, locale);
  }

  async runIdle(agent) {
    const job = this.job(agent);
    if (!queued(job) || this.disposed) return;
    try {
      await agent.runMaintenance((signal) => this.runPending(agent, signal, true));
    } catch (error) {
      // A turn may win admission between the click and maintenance. Keep it queued for pre-step.
      if (agent.status !== "idle") return;
      job.pending = undefined;
      job.pendingRoute = undefined;
      job.pendingMechanical = false;
      job.pendingOfficial = false;
      job.pendingCommandId = undefined;
      job.pendingLocale = undefined;
      this.fail(job, error);
    }
  }
  async runPending(agent, signal, idle) {
    const job = this.job(agent);
    const target = job.pending;
    const route = job.pendingRoute;
    const mechanical = job.pendingMechanical;
    const official = job.pendingOfficial;
    const commandId = job.pendingCommandId;
    if (!queued(job) || this.disposed) return;
    const locale = job.pendingLocale ?? this.locale();
    job.pendingLocale = undefined;
    job.pending = undefined;
    job.pendingRoute = undefined;
    job.pendingMechanical = false;
    job.pendingOfficial = false;
    job.pendingCommandId = undefined;
    // Captured before the official leg so a failure can be classified: a genuine
    // summarizer failure is retryable, a partial commit or a changed surface is not.
    const generation = agent.session.surface?.replaceGeneration;
    const firstEvent = agent.session.seq;
    try {
      if (mechanical) await this.mechanical(agent, signal, commandId, { owner: idle ? null : "current-turn", replaced: mechanical.replaced, locale });
      else if (official) {
        try {
          await this.official(agent, signal, commandId, idle, "manual", locale);
        } catch (error) {
          // `rescue`: the official leg went first and failed, so the configured
          // model takes over once the failure count reaches the configured
          // threshold — the same rule the automatic path uses, read from the same
          // counter, so both paths tell the user one story.
          if (signal.aborted) throw error;
          const live = this.settings.get();
          if (!live.enabled || !this.officialFailureIsRetryable(agent, generation, firstEvent)) throw error;
          job.view.failures++;
          if (job.view.failures < live.rescueAfterFailures) throw error;
          const handoff = route?.target ?? target ?? this.configured(live);
          if (!handoff?.provider || !handoff.model) {
            // Reached the threshold with nowhere to go. Report it *here* rather than
            // rethrowing: `official()` already wrote its own failure into the view,
            // and `runPending`'s catch only updates a still-"queued" view, so a bare
            // throw would leave the user reading the summarizer's error and never
            // learn that the missing setting is the thing to fix.
            const missing = hostError(locale, "missingRescue", undefined, { cause: error });
            this.fail(job, missing);
            throw missing;
          }
          // `official()` recorded the failure; clear it so the handoff starts from
          // a clean observable state rather than inheriting a stale `blocked`.
          job.blocked = false;
          await this.rescue(agent, this.binding(agent, locale), handoff, signal, idle, undefined, commandId, route, "manual", locale);
        }
      }
      else await this.rescue(agent, this.binding(agent, locale), target, signal, idle, undefined, commandId, route, "manual", locale);
    } catch (error) {
      if (!signal.aborted && job.view.phase === "queued") this.fail(job, error);
    }
  }

  /**
   * Whether a failed official attempt may legitimately be handed to the model.
   *
   * A compaction transaction that failed while summarizing leaves one
   * `compaction/end` carrying the error and no `compaction/summary`, which is the
   * only shape a retry can safely sit on top of. Anything else — a partially
   * committed replace, a surface that moved underneath us, a cancelled run — must
   * surface as-is: retrying it would either double-apply a summary or compact a
   * range that no longer exists.
   *
   * Single-sourced because both the automatic region wrapper and the manual
   * button now make this decision, and two divergent copies of the rule would
   * drift into exactly the kind of "same setting, two behaviours" bug this
   * release exists to remove.
   */
  officialFailureIsRetryable(agent, generation, firstEvent) {
    if (agent.session.surface?.replaceGeneration !== generation) return false;
    let events;
    try {
      events = agent.session.snapshotEvents(firstEvent);
    } catch {
      return false;
    }
    if (!Array.isArray(events)) return false;
    const failed = events.some((event) => event.type === "compaction/end" && event.data?.error);
    const summarized = events.some((event) => event.type === "compaction/summary");
    return failed && !summarized;
  }


  /**
   * Run the official summarizer for one manual compaction.
   *
   * This is what the first button promises under `mode: "rescue"`: the official
   * engine goes first and only a failure hands the work to the configured model.
   * Without it the button silently folded history instead, which destroyed detail
   * the user never agreed to lose.
   *
   * `originalNow` is the engine's own `compactNow` captured before this plugin
   * replaced it, so this reaches the real summarizer rather than re-entering the
   * wrapper.
   *
   * **It must not run inside a maintenance job.** The official `compactNow` opens
   * with `agent.runMaintenance(...)` of its own, and `runMaintenance` throws when
   * the agent is already in a non-idle phase:
   *
   *     agent "<id>" already has active work
   *
   * `runIdle` and `runPending(idle=false)` both arrive here already holding a
   * maintenance lease, so calling `originalNow` directly nested one maintenance
   * inside another and failed every single time with the official engine's
   * `ManualCompactionError("busy", "manual compaction requires an idle agent with
   * no waking queued work")`. That message describes the *nested* call, not the
   * session, so it looked like a busy agent and sent the user hunting through
   * model settings. `bypass` is how the caller says it already owns the lease: the
   * official entry is then driven body-direct instead (see `officialBody`).
   */
  async official(agent, outerSignal, sourceCommandId, idle, origin = "manual", locale = this.locale()) {
    const job = this.job(agent);
    if (job.abort) throw hostError(locale, "existingJob");
    const abort = new AbortController();
    job.abort = abort;
    const signal = AbortSignal.any([outerSignal, abort.signal]);
    const work = (async () => {
      try {
        signal.throwIfAborted();
        const binding = this.binding(agent, locale);
        if (typeof binding.originalNow !== "function") throw hostError(locale, "officialNotReady");
        // Priced before the run, because the official summarizer replaces the very
        // surface this reads. Without it a successful official run had nothing to
        // report and the pane silently undercounted every 官方优先 click.
        const before = this.measureSurface(binding, agent);
        // Reset per run: a stale flag from a previous attempt would attribute this
        // run's failure to a request it never made.
        this.lastOfficialAttempted = false;
        this.lastOfficialTarget = undefined;
        job.view = { phase: "running", message: hostMessage("officialRunning"), failures: job.view.failures, beforeTokens: before.tokens };
        // `idle` is false inside a turn (pre-step) and also false in `runIdle`,
        // which does not report its own lease. Both callers hold a maintenance
        // lease, so the official entry is always driven body-direct here.
        const result = await this.officialBody(binding, agent, signal, sourceCommandId, idle, locale);
        job.blocked = false;
        // The official summarizer is a model compaction: it spends a real request
        // and the pane's model group is where spending is accounted. A null result
        // means nothing was compactable, so there is no run to count.
        if (result) {
          const afterTokens = before.fixed + before.meter.measure(agent.session).surfaceTokens;
          job.view = {
            phase: "done",
            message: hostMessage("officialDone"),
            failures: 0,
            beforeTokens: before.tokens,
            afterTokens
          };
          noteModel(before.tokens, afterTokens, origin);
          // `compactSurfaceRegion`'s result does not carry the model identity, so the
          // summarizer callback stashed it while it ran. An official run records the
          // model the official route chose — the conversation's model, not the
          // configured saviour.
          noteModelTarget(this.lastOfficialTarget ?? {});
          this.lastOfficialTarget = undefined;
        } else {
          job.view = { phase: "done", message: hostMessage("noHistory"), failures: 0, beforeTokens: before.tokens };
        }
        return result;
      } catch (error) {
        if (signal.aborted) job.view = { ...job.view, phase: "idle", message: hostMessage("cancelled") };
        else {
          this.fail(job, error);
          // An official attempt that broke still spent a request, so it counts. A
          // failure before any request was made — an unreachable backend, a session
          // with nothing to compact — did not, and counting it would make 「失败」
          // depend on configuration state rather than on spend.
          if (!signal.aborted && this.lastOfficialAttempted) noteModelFailure();
        }
        throw error;
      } finally {
        job.abort = undefined;
        job.work = undefined;
        this.lastOfficialAttempted = false;
        void idle;
      }
    })();
    job.work = work;
    return work;
  }

  /**
   * The official `compactNow` body, driven without opening a maintenance lease.
   *
   * Byte-for-byte the same sequence the official engine runs — select the
   * compactable range at a zero retained tail, then hand it to
   * `compactSurfaceRegion` with the official summarizer callback — except that it
   * is re-entered from a caller that already owns the lease. Compaction is the
   * only difference: the official version wraps this in `runMaintenance`, which
   * cannot nest.
   *
   * The range, stability, flush and error translation all mirror the official
   * entry so a manual official run produces exactly the markers and surface op an
   * official `/compact` would; `summary-error` goes through the same waterfall so
   * a recovery hook sees this run too.
   */
  async officialBody(binding, agent, signal, sourceCommandId, idle, locale = this.locale()) {
    const meter = binding.ctx.tokenMeter;
    const measurement = meter.measure(agent.session);
    const range = selectCompactableRange(agent.session, measurement, 0, locale);
    if (range === null) return null;
    return compactSurfaceRegion({
      meter,
      summarize: (input, owner, abortSignal) => this.officialSummarize(binding, input, owner, abortSignal, locale),
      recover: (error, ownerAgent, sourceEventSeqs, abortSignal) => binding.ctx.waterfall("compaction/summary-error", {
        session: ownerAgent.session,
        sourceEventSeqs,
        error,
        ...(abortSignal === undefined ? {} : { signal: abortSignal })
      }, () => false)
    }, agent.session, range.start, range.end, agent, {
      // An idle session has no open turn, so the bracket owner must be null. Inside
      // a turn the official entry uses `owner: null` too — but the core rejects that
      // when an open turn exists, so the turn's own owner is required instead.
      owner: idle ? null : "current-turn",
      locale,
      stability: idle ? "selected-span" : "whole-surface",
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
      ...(idle ? { flush: async () => { await binding.ctx.sessions.flush(agent.session); } } : {})
    }, signal);
  }

  /**
   * The official summarizer, reached through whatever the engine exposes.
   *
   * The official engine resolves its own provider/model precedence (configured
   * summarization target, then the session's routed request, then the agent's own
   * options). Reimplementing that here would drift, so the engine's own
   * `summarize` is preferred when it is reachable. When a wrapped engine does not
   * expose one, the session's routed config is used, which is the same value the
   * official precedence picks for a conversation that has already sent a request.
   */
  async officialSummarize(binding, input, owner, signal, locale = this.locale()) {
    // From here on a real request is spent, so a failure is worth counting. Set
    // before the call, not after: a summarize that throws has already burned the
    // request, and that is exactly the cost 「失败」 exists to report.
    this.lastOfficialAttempted = true;
    if (typeof binding.engine.summarize === "function") {
      // The engine's own summarizer reports the provider/model it chose, and
      // `compactSurfaceRegion` does not pass those out on its result — it keeps only
      // the summary text and the range. Recording them here is the only way the
      // pane can name the model an official run actually used.
      const result = await binding.engine.summarize.call(binding.engine, input, owner, signal);
      this.lastOfficialTarget = result?.provider && result.model
        ? { provider: result.provider, model: result.model, reasoningEffort: result.reasoningEffort }
        : undefined;
      return result;
    }
    const header = owner.session.requestHeader();
    const target = header?.config;
    if (!target?.provider || !target.model) throw hostError(locale, "officialNoModel");
    this.lastOfficialTarget = { provider: target.provider, model: target.model };
    return compress(binding.ctx, input, owner, {
      target: { provider: target.provider, model: target.model },
      signal,
      locale,
      extraPrompt: this.settings.get().rescueExtraPrompt,
      // `compress` reports chunk progress unconditionally; the caller owns the
      // visible message, so this path only needs the callback to exist.
      progress: () => {}
    });
  }

  fail(job, error) {
    job.blocked = true;
    job.view = { ...job.view, phase: "failed", message: { error } };
  }

  /**
   * Run the mechanical fold as a real compaction transaction.
   *
   * The replacement is `compactSurfaceRegion`, so the log gets the same marker
   * triple, surface-op shape and stability checks as the model path — a folded
   * session stays readable by history, undo and everything else. Only the
   * summarizer differs: `foldSummary` builds the card from the replayed messages
   * with no network call.
   *
   * @param options.owner - `null` for an idle session, `"current-turn"` inside a turn.
   * @param options.range - fixed span (automatic path); omit to select the whole compactable range.
   * @param options.replaced - counted as a `replaceDefault` fold rather than a manual one.
   */
  async mechanical(agent, outerSignal, sourceCommandId, options = {}) {
    const locale = options.locale ?? this.locale();
    const job = this.job(agent);
    if (job.abort) throw hostError(locale, "existingJob");
    const abort = new AbortController();
    job.abort = abort;
    const signal = AbortSignal.any([outerSignal, abort.signal]);
    const work = (async () => {
      try {
        signal.throwIfAborted();
        const binding = this.binding(agent, locale);
        const meter = binding.ctx.tokenMeter;
        const header = agent.session.requestHeader();
        const before = meter.measure(agent.session);
        // Match the model path's fixed-overhead accounting so the two report
        // comparable before/after numbers on the same footer.
        const tools = header?.tools;
        const fixed = tools?.length ? Math.ceil(JSON.stringify(tools).length / 4) + 4 : 0;
        const beforeTokens = fixed + before.surfaceTokens;
        job.view = { phase: "running", kind: "mechanical", message: hostMessage("foldRunning"), failures: job.view.failures, beforeTokens };
        // A zero retained tail is the point of a fold: replace every compactable
        // node with the card. `selectCompactableRange` still keeps tool pairs balanced.
        const range = options.range ?? selectCompactableRange(agent.session, before, 0, locale);
        if (!range) throw hostError(locale, "tooLittleToFold");
        const result = await compactSurfaceRegion({
          meter,
          summarize: async (input) => foldSummary(input),
          recover: (error, ownerAgent, sourceEventSeqs, abortSignal) => binding.ctx.waterfall("compaction/summary-error", {
            session: ownerAgent.session,
            sourceEventSeqs,
            error,
            ...(abortSignal === undefined ? {} : { signal: abortSignal })
          }, () => false)
        }, agent.session, range.start, range.end, agent, {
          owner: options.owner ?? null,
          locale,
          stability: options.owner === "current-turn" ? "whole-surface" : "selected-span",
          ...(sourceCommandId ? { sourceCommandId } : {}),
          ...(options.owner === null ? { flush: async () => { await binding.ctx.sessions.flush(agent.session); } } : {})
        }, signal);
        job.blocked = false;
        job.view = {
          phase: "done",
          message: { fold: { items: result.shadowedSeqs.length, tokens: result.shadowedTokenCount } },
          failures: 0,
          beforeTokens,
          afterTokens: fixed + meter.measure(agent.session).surfaceTokens
        };
        noteFold(options.replaced ? "replaced" : "manual", { beforeTokens, afterTokens: job.view.afterTokens });
        return result;
      } catch (error) {
        if (signal.aborted) job.view = { ...job.view, phase: "idle", message: hostMessage("foldCancelled") };
        else this.fail(job, error);
        throw error;
      } finally {
        job.abort = undefined;
        job.work = undefined;
      }
    })();
    job.work = work;
    return work;
  }

  /**
   * Run the model summarizer over the compactable range.
   *
   * Unchanged from dsh-compact-saviour: it prices the request against a window it
   * resolves, so a small conversation model can be compacted by a large helper,
   * and it refuses to start when the fixed overhead alone overflows.
   */
  /**
   * Run one model compaction.
   *
   * @param agent - the session owner.
   * @param binding - its scope binding.
   * @param target - provider/model to summarize with.
   * @param outerSignal - caller's abort signal.
   * @param idle - whether the session was idle when this was queued.
   * @param selected - fixed span, when the caller picked one.
   * @param sourceCommandId - the invoking command, recorded on the events.
   * @param lease - an already-resolved compaction route.
   * @param origin - `"auto"` when a threshold/overflow triggered this, `"manual"`
   *   when the user asked for it. Feeds the split counters only; it changes no
   *   behaviour, which is why it is the last parameter and optional.
   */
  async rescue(agent, binding, target, outerSignal, idle, selected, sourceCommandId, lease, origin, locale = this.locale()) {
    const job = this.job(agent);
    if (job.abort) throw hostError(locale, "existingJob");
    const abort = new AbortController();
    job.abort = abort;
    let signal = AbortSignal.any([outerSignal, abort.signal]);
    const work = (async () => {
      try {
        signal.throwIfAborted();
        const route = lease ?? this.routes?.resolve(agent);
        if (route) signal = AbortSignal.any([signal, route.signal]);
        route?.assertCurrent();
        target = route?.target ?? target;
        if (!target?.provider || !target.model) throw hostError(locale, "chooseModel");
        const meter = binding.ctx.tokenMeter;
        const current = route?.context ?? this.current(agent);
        const header = agent.session.requestHeader();
        // Reprice retained images for the model selected for the next request.
        const effectiveHeader = header && current ? { ...header, config: { ...header.config, provider: current.provider, model: current.model } } : header;
        const before = meter.measure(agent.session, effectiveHeader);
        // Provider usage is a calibration anchor, not a measurement of immutable
        // overhead. Price the actual tool schemas instead, matching token-meter.
        const tools = effectiveHeader?.tools;
        const fixed = tools?.length ? Math.ceil(JSON.stringify(tools).length / 4) + 4 : 0;
        const beforeTokens = fixed + before.surfaceTokens;
        job.view = { phase: "running", message: hostMessage("modelRunning"), failures: job.view.failures, beforeTokens };
        const info = current ? await binding.ctx.llm.resolveModelInfo(current.provider, current.model, signal) : undefined;
        signal.throwIfAborted();
        route?.assertCurrent();
        if (info && (info.provider !== current?.provider || info.id !== current.model)) throw hostError(locale, "contextRouteMismatch");
        const contextWindow = info?.context?.contextWindow;
        if (!contextWindow) throw hostError(locale, "contextWindowUnknown");
        const room = Math.floor(contextWindow * 0.75) - fixed - (effectiveHeader?.config.maxTokens ?? info?.defaultMaxTokens ?? 8192);
        if (room < 4000) throw hostError(locale, "fixedOverhead");
        const retain = Math.min(12000, Math.floor(room * 0.3), Math.floor(before.surfaceTokens * 0.2));
        const range = selected ?? selectCompactableRange(agent.session, before, retain, locale);
        if (!range) throw hostError(locale, "tooLittleToCompact");
        const from = before.nodes.findIndex((node) => node.seq === range.start);
        const to = before.nodes.findIndex((node) => node.seq === range.end);
        const untouched = before.nodes.reduce((sum, node, index) => sum + (index < from || index > to ? node.tokens : 0), 0);
        const maxSummaryTokens = Math.floor(room - untouched - 1000);
        if (maxSummaryTokens < 1500) throw hostError(locale, "retainedOverhead");
        const summaryBudget = Math.min(6000, maxSummaryTokens);
        const result = await compactSurfaceRegion({
          meter,
          summarize: (input, owner, abortSignal) => this.compressWithFallback(binding.ctx, input, owner, {
            targets: this.targetCandidates(target, route),
            signal: abortSignal ?? signal,
            summaryBudget,
            maxSummaryTokens,
            routeLease: route,
            extraPrompt: this.settings.get().rescueExtraPrompt,
            locale,
            progress: (completed, total, message, progress) => {
              job.view = {
                ...job.view,
                completed,
                total,
                stage: progress?.stage,
                message: progress
                  ? { key: progress.key, params: progress.params, suffix: total > 1 ? ` ${completed}/${total}` : "" }
                  : message ?? hostMessage(total === 1 ? "generatingSummary" : "chunkProgress", { completed, total })
              };
            }
          }),
          recover: (error, ownerAgent, sourceEventSeqs, abortSignal) => binding.ctx.waterfall("compaction/summary-error", {
            session: ownerAgent.session,
            sourceEventSeqs,
            error,
            ...(abortSignal === undefined ? {} : { signal: abortSignal })
          }, () => false)
        }, agent.session, range.start, range.end, agent, {
          owner: idle ? null : "current-turn",
          locale,
          stability: idle ? "selected-span" : "whole-surface",
          ...(sourceCommandId ? { sourceCommandId } : {}),
          ...(idle ? { flush: async () => { await binding.ctx.sessions.flush(agent.session); } } : {})
        }, signal);
        job.blocked = false;
        job.view = {
          phase: "done",
          message: hostMessage("modelDone"),
          failures: 0,
          beforeTokens,
          afterTokens: fixed + meter.measure(agent.session, effectiveHeader).surfaceTokens
        };
        noteModel(job.view.beforeTokens, job.view.afterTokens, origin);
        // The committed result names the model that actually produced the summary.
        // On a fallback run that is model 2, which is exactly what the pane needs to
        // show — reading it back off the settings would report model 1 and hide the
        // fallback entirely.
        noteModelTarget({
          provider: result?.provider ?? target?.provider,
          model: result?.model ?? target?.model,
          reasoningEffort: result?.reasoningEffort ?? target?.reasoningEffort,
          fellBack: Boolean(this.lastFallback?.used),
          failedProvider: this.lastFallback?.failedProvider,
          failedModel: this.lastFallback?.failedModel
        });
        this.lastFallback = undefined;
        return result;
      } catch (error) {
        // A cancelled run is not a failure: the user asked for it, and counting it
        // would make the pane's failure count depend on how often someone clicked
        // cancel. Only a run that genuinely broke is recorded.
        if (signal.aborted) job.view = { ...job.view, phase: "idle", message: hostMessage("modelCancelled") };
        else {
          this.fail(job, error);
          noteModelFailure();
        }
        throw error;
      } finally {
        job.abort = undefined;
        job.work = undefined;
      }
    })();
    job.work = work;
    return work;
  }

  /** Fold counters plus the live engine count, for the diagnostics pane. */
  foldStats() {
    return { live: this.bindings.size, ...hookStats() };
  }
}

export { formatTokenCount };
